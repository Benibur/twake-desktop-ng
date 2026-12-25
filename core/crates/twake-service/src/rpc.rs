//! Local service API: JSON-RPC 2.0 over a Unix socket (`<data-dir>/twake-sync.sock`, mode
//! 600, one JSON object per line), for the Electron UI and the CLI. Documented in
//! `core/README.md` (« API locale du service »).
//!
//! Methods: `status`, `activity`, `ops.list`, `ops.retry`, `ops.revert`, `conflicts.list`,
//! `conflicts.resolve`, `pin`, `unpin`, `pause`, `resume`, `settings.get`, `settings.set`,
//! `subscribe` (then the server pushes `event` notifications: `{"type": "activity", ...}` and
//! `{"type": "status", ...}`).
//!
//! For the office editor (ADR 016): `item.info {path | local_path | id}` (server id, revision,
//! state: what the extended attributes give, without `getfattr`), `edit.begin {id, lease_s}`
//! / `edit.end {id}` (edit lock: server changes to the file are held back while it is open in
//! the local editor; the lock is a lease renewed by calling `edit.begin` again, and is dropped
//! when the connection that took it closes) and `cache.keep_fresh {id, duration_s}` (new
//! server versions of a recently edited document are downloaded into the cache at once).
//!
//! For the launcher: `search.names {q, limit?, dir?, type?}` (names of the whole tree, offline
//! included; `twake_core::search`); `search.query`, `search.status`, `search.reindex` (local
//! full-text index, ADR 028: `search_rpc.rs`).

use crate::engine::{Shared, Wake};
use crate::vfs::item_state;
use serde_json::{Map, Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use twake_core::planner::Resolution;
use twake_core::settings::Settings;
use twake_core::store::{CacheEntry, Node, Store};

pub fn socket_path(data_dir: &Path) -> PathBuf {
    data_dir.join("twake-sync.sock")
}

/// Starts the server thread. The socket is created with mode 600 (owner only).
pub fn serve(path: &Path, shared: Arc<Shared>) -> std::io::Result<()> {
    let _ = std::fs::remove_file(path);
    // Created under a restrictive umask, then chmod (belt and braces).
    // SAFETY: umask is process-wide but only changed around bind().
    let old = unsafe { libc::umask(0o177) };
    let listener = UnixListener::bind(path);
    unsafe { libc::umask(old) };
    let listener = listener?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    tracing::info!(socket = %path.display(), "JSON-RPC API listening");
    std::thread::Builder::new()
        .name("rpc".into())
        .spawn(move || {
            static NEXT_CONN: AtomicU64 = AtomicU64::new(1);
            for conn in listener.incoming() {
                let Ok(conn) = conn else { continue };
                let shared = shared.clone();
                let conn_id = NEXT_CONN.fetch_add(1, Ordering::Relaxed);
                std::thread::spawn(move || {
                    if let Err(e) = handle(conn, &shared, conn_id) {
                        tracing::debug!("rpc connection closed: {e}");
                    }
                    // Edit locks do not outlive the editor's connection.
                    shared.unlock_conn(conn_id);
                });
            }
        })?;
    Ok(())
}

#[derive(Debug)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

pub fn err(code: i64, message: impl Into<String>) -> RpcError {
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

fn handle(conn: UnixStream, shared: &Arc<Shared>, conn_id: u64) -> std::io::Result<()> {
    let mut out = conn.try_clone()?;
    let reader = BufReader::new(conn);
    let mut store = Store::open(&shared.db_path).map_err(std::io::Error::other)?;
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
        let mut event = |params: Value| {
            let v = json!({"jsonrpc": "2.0", "method": "event", "params": params});
            write_line(&mut out, &v).is_ok()
        };
        let resp = match dispatch(&mut store, shared, conn_id, &method, &params, &mut event) {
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

fn write_line(out: &mut UnixStream, v: &Value) -> std::io::Result<()> {
    let mut s = v.to_string();
    s.push('\n');
    out.write_all(s.as_bytes())
}

/// What the contents kept on this computer take. Counting goes through everything pinned (0.2 s for 100,000 files): it is
/// done again only once the database has changed, and takes a tenth of the time at most.
#[derive(Default)]
struct Kept {
    /// Version of the database counted, and when it may be counted again.
    counted: Option<(i64, Instant)>,
    figures: Map<String, Value>,
}

impl Kept {
    fn figures(&mut self, store: &Store) -> Map<String, Value> {
        let version = store.version().unwrap_or(0);
        if self
            .counted
            .is_none_or(|(v, next)| v != version && Instant::now() >= next)
        {
            let t0 = Instant::now();
            let (cache_bytes, cache_files) = store.cache_usage().unwrap_or((0, 0));
            let (pinned_roots, pinned_files) = store.pinned_counts().unwrap_or((0, 0));
            self.figures = Map::from_iter(
                [
                    ("cache_bytes", cache_bytes),
                    ("cache_files", cache_files),
                    ("pinned_bytes", store.pinned_bytes().unwrap_or(0)),
                    ("pinned_files", pinned_files),
                    ("pinned_roots", pinned_roots),
                ]
                .map(|(k, v)| (k.to_owned(), json!(v))),
            );
            self.counted = Some((version, Instant::now() + t0.elapsed() * 9));
        }
        self.figures.clone()
    }
}

/// Pushes `event` notifications (new activity entries, status changes) until the client
/// disconnects. The activity table is the event source: nothing is lost between polls.
fn stream_events(
    out: &mut UnixStream,
    store: &Store,
    shared: &Shared,
    params: &Value,
) -> std::io::Result<()> {
    let mut last = match params["after_id"].as_i64() {
        Some(a) => a,
        None => store.last_activity_id().unwrap_or(0),
    };
    let mut last_status = String::new();
    let mut last_conflicts = String::new();
    let mut kept = Kept::default();
    loop {
        for a in store.activity_since(last, 100).unwrap_or_default() {
            last = a.id;
            write_line(
                out,
                &json!({"jsonrpc": "2.0", "method": "event",
                "params": {"type": "activity", "entry": a}}),
            )?;
        }
        // Open conflicts changed (new, resolved): the whole list, for the dialog.
        if let Ok(list) = conflicts_list(store, false) {
            let key = json!(
                list.as_array()
                    .map(|a| a
                        .iter()
                        .map(|c| (c["id"].clone(), c["modified_by"].clone()))
                        .collect::<Vec<_>>())
                    .unwrap_or_default()
            )
            .to_string();
            if key != last_conflicts {
                if !last_conflicts.is_empty() {
                    write_line(
                        out,
                        &json!({"jsonrpc": "2.0", "method": "event",
                        "params": {"type": "conflicts", "conflicts": list}}),
                    )?;
                }
                last_conflicts = key;
            }
        }
        let st = status_value(store, shared, &mut kept);
        let key = json!([
            st["state"],
            st["pending_ops"],
            st["conflicts"],
            st["offline"],
            st["paused"],
            st["transfer"],
            st["error_kind"],
            st["warning_kind"],
            st["folder"],
            kept.figures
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

fn status_value(store: &Store, shared: &Shared, kept: &mut Kept) -> Value {
    let mut st = shared.status.lock().unwrap().clone();
    // Live values (the engine's snapshot may be a few seconds old).
    let paused = shared.paused.load(Ordering::Relaxed);
    if let Some(o) = st.as_object_mut() {
        o.insert(
            "pending_ops".into(),
            json!(store.pending_ops().unwrap_or(0)),
        );
        o.insert(
            "conflicts".into(),
            json!(store.conflicts(true).map(|c| c.len()).unwrap_or(0)),
        );
        o.insert("failed_ops".into(), json!(store.failed_ops().unwrap_or(0)));
        o.insert(
            "refused_ops".into(),
            json!(store.refused_ops().unwrap_or(0)),
        );
        o.insert("paused".into(), json!(paused));
        // Space of this service (ADR 034: one service per account): the app checks it talks to the right one.
        if let Ok(Some(i)) = store.meta_get("instance") {
            o.insert("instance".into(), json!(i));
        }
        o.insert("edit_locks".into(), json!(shared.edit_locks.len()));
        o.insert("offline".into(), json!(shared.net.recently_offline()));
        o.insert("metered".into(), json!(shared.net.metered()));
        o.insert(
            "prefetch_suspended".into(),
            json!(shared.prefetch_suspended.load(Ordering::Relaxed)),
        );
        o.extend(shared.vfs.figures());
        if paused {
            o.insert("state".into(), json!("paused"));
            if let Some(u) = shared.figures.lock().unwrap().get("paused_until") {
                o.insert("paused_until".into(), u.clone());
            }
        } else if shared.net.os_down() {
            o.insert("state".into(), json!("offline"));
        }
        o.extend(kept.figures(store));
        if let Some(t) = twake_core::transfer::transfers().snapshot() {
            o.insert("transfer".into(), t);
        } else {
            o.remove("transfer");
        }
        let db = &shared.db_path;
        let wal = db.with_file_name("twake.db-wal");
        let db_bytes = [db.as_path(), wal.as_path()]
            .iter()
            .filter_map(|p| std::fs::metadata(p).ok())
            .map(|m| m.len())
            .sum::<u64>();
        o.insert("db_bytes".into(), json!(db_bytes));
    }
    st
}

/// Visible children of a folder with their size and offline state (`tree.list`): folders
/// only, unless `files` is true.
fn tree_list(store: &Store, params: &Value) -> Result<Value, RpcError> {
    let dir = target(
        store,
        &json!({"path": params["path"].as_str().unwrap_or("/"), "id": params["id"]}),
    )?;
    if !dir.is_dir() {
        return Err(err(-32602, "not a folder"));
    }
    let with_files = params["files"].as_bool().unwrap_or(false);
    let inherited = store.is_pinned(&dir)?;
    let base = store.path_of(&dir)?;
    let mut out = Vec::new();
    let (children, cached) = if with_files {
        (
            store.children(&dir.id)?,
            store.cached_md5_of_children(&dir.id)?,
        )
    } else {
        (store.child_dirs(&dir.id)?, Default::default())
    };
    for c in children {
        let path = if base == "/" {
            format!("/{}", c.name)
        } else {
            format!("{base}/{}", c.name)
        };
        let pinned = c.pinned || inherited;
        // dir_id, rev, md5, mime, mtime: what the Drive window needs to build file documents
        // offline (lot 8, app/src/apps).
        let mut v = json!({"id": c.id, "path": path, "name": c.name,
            "type": if c.is_dir() { "directory" } else { "file" }, "pinned": pinned,
            "pinned_by_parent": inherited && !c.pinned, "dir_id": dir.id, "rev": c.rev,
            "md5": c.md5, "mime": c.mime, "mtime": c.mtime});
        add_meta(store, &c, &mut v)?;
        if c.is_dir() {
            let s = store.subtree_stats(&c.id)?;
            v["size"] = json!(s.bytes);
            v["files"] = json!(s.files);
            v["has_children"] = json!(s.has_dirs || (with_files && s.files > 0));
            v["partially_pinned"] = json!(!pinned && s.pinned_below > 0);
            if pinned {
                let done = s.available >= s.files;
                v["offline_state"] = json!(if done { "up_to_date" } else { "downloading" });
                if !done {
                    v["progress"] = json!((s.available * 100).checked_div(s.files).unwrap_or(100));
                }
            } else {
                v["offline_state"] = json!("none");
            }
        } else {
            let avail = Store::is_available_among(&c, &cached);
            v["size"] = json!(c.size);
            v["has_children"] = json!(false);
            v["offline_state"] = json!(match (pinned, avail) {
                (_, true) => "up_to_date",
                (true, false) => "downloading",
                (false, false) => "none",
            });
        }
        out.push(v);
    }
    Ok(json!(out))
}

/// Favourite flag and references of the server document (`favorite`, `referenced_by`):
/// favourites and sharings of the Drive window offline (lot 8).
fn add_meta(store: &Store, n: &Node, v: &mut Value) -> Result<(), RpcError> {
    let m = store.file_meta(&n.id)?;
    v["favorite"] = json!(m.favorite);
    v["referenced_by"] = json!(m.referenced_by);
    Ok(())
}

/// `files.query {view, limit?, offset?, ref_type?}`: the views of Twake Drive that are not a
/// folder, for the Drive window offline (lot 8). `recent`: files of the personal drive, most
/// recently modified first; `favorites`: favourites; `referenced`: items with references
/// (`ref_type`: only those of one type, e.g. `io.cozy.sharings`). Entries: the fields of
/// `item.info` that describe the item (no `local_path`, `state`, lock).
fn files_query(store: &Store, params: &Value) -> Result<Value, RpcError> {
    let view: twake_core::views::FilesView = params["view"]
        .as_str()
        .ok_or_else(|| err(-32602, "expected \"view\": recent | favorites | referenced"))?
        .parse()
        .map_err(|e: twake_core::Error| err(-32602, e.to_string()))?;
    let limit = params["limit"].as_u64().unwrap_or(50).min(1000) as usize;
    let offset = params["offset"].as_u64().unwrap_or(0) as usize;
    let mut out = Vec::new();
    for n in store.files_view(view, params["ref_type"].as_str(), limit, offset)? {
        let mut v = json!({"id": n.id, "path": store.path_of(&n)?, "name": n.name,
            "type": if n.is_dir() { "directory" } else { "file" }, "size": n.size,
            "dir_id": n.parent_id, "rev": n.rev, "md5": n.md5, "mime": n.mime, "mtime": n.mtime,
            "pinned": store.is_pinned(&n)?, "available": !n.is_dir() && store.is_available(&n)?});
        add_meta(store, &n, &mut v)?;
        out.push(v);
    }
    Ok(json!(out))
}

/// Frees the space used by an item (`cache.evict {path | id}`, Nautilus « Libérer de
/// l'espace »): removes its "always available" flag, then its cached contents (files below a
/// folder). `{all: true}`: every cached content that is not pinned. Contents waiting to be
/// sent are never in the cache (pending folder). A file system that keeps the contents itself
/// does the rest ([`crate::vfs::Vfs::free`]).
fn cache_evict(store: &Store, shared: &Shared, params: &Value) -> Result<Value, RpcError> {
    let entries = if params["all"].as_bool() == Some(true) {
        store.clear_keep_fresh(true)?;
        store
            .cache_eviction_candidates(usize::MAX >> 1)?
            .into_iter()
            .map(|e| (e.id, e.path, e.size))
            .collect::<Vec<_>>()
    } else {
        let n = target_any(store, shared, params)?;
        if n.pinned {
            store.set_pinned(n.ino, false)?;
            store.log_activity("unpin", json!({"path": store.path_of(&n)?, "id": n.id}))?;
        }
        if let Some(a) = store.ancestors(&n)?.into_iter().find(|a| a.pinned) {
            return Err(err(
                -32000,
                format!("kept on this device by the folder {}", store.path_of(&a)?),
            ));
        }
        let entries = store.cache_entries_under(&n.id)?;
        for (id, _, _) in &entries {
            store.set_keep_fresh(id, None)?;
        }
        entries
    };
    let (mut files, mut bytes) = (0u64, 0u64);
    let mut not_ours = Vec::new();
    for (id, path, size) in entries {
        let path = store.cache_remove(&id)?.unwrap_or(path);
        if path.is_empty() {
            not_ours.push(id);
        } else {
            let _ = std::fs::remove_file(path);
        }
        files += 1;
        bytes += size;
    }
    if !not_ours.is_empty() {
        shared.vfs.free(&not_ours);
    }
    if files > 0 {
        store.log_activity(
            "evicted",
            json!({"files": files, "bytes": bytes, "path": params["path"]}),
        )?;
    }
    shared.wake(Wake::Api);
    Ok(json!({"evicted_files": files, "evicted_bytes": bytes}))
}

/// Details of a conflict for the dialog: the local version (the conflict copy, made from
/// this device's content) and the server version (the original item, with its author when
/// the server tells: `modified_by`, null while unknown).
fn conflict_details(o: &mut Value, orig: Option<&Node>, copy: Option<&Node>) {
    if let Some(c) = copy {
        o["local"] = json!({"modified_at": c.mtime, "size": c.size});
    }
    let by = o["modified_by"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if let Some(n) = orig {
        o["remote"] = json!({"modified_at": n.mtime, "size": n.remote.size,
            "trashed": n.remote.trashed || o["kind"] == "deleted_remote", "modified_by": by});
    }
}

/// `conflicts.list` (open ones, or all).
fn conflicts_list(store: &Store, all: bool) -> Result<Value, RpcError> {
    let mut v = Vec::new();
    for c in store.conflicts(!all)? {
        let orig = store.node_by_ino(c.orig_ino)?;
        let copy = store.node_by_ino(c.copy_ino)?;
        let mut o = serde_json::to_value(&c).unwrap_or_default();
        o["orig_path"] = json!(orig.as_ref().map(|n| store.path_of(n)).transpose()?);
        o["copy_path"] = json!(copy.as_ref().map(|n| store.path_of(n)).transpose()?);
        o["copy_uploaded"] = json!(copy.as_ref().map(|n| !n.is_tmp()));
        conflict_details(&mut o, orig.as_ref(), copy.as_ref());
        v.push(o);
    }
    Ok(json!(v))
}

/// Node designated by `{"id": …}` or `{"path": "/Docs/x"}` (drive path).
fn target(store: &Store, params: &Value) -> Result<Node, RpcError> {
    let n = if let Some(id) = params["id"].as_str() {
        store.node_by_id(id)?
    } else if let Some(p) = params["path"].as_str() {
        store.resolve(p)?
    } else {
        return Err(err(-32602, "expected \"id\" or \"path\""));
    };
    n.ok_or_else(|| err(-32004, "no such item"))
}

/// Like [`target`], also accepting `{"local_path": "/home/u/Twake Drive/Docs/x"}` (a path in
/// the mount, with the local names the mount shows).
fn target_any(store: &Store, shared: &Shared, params: &Value) -> Result<Node, RpcError> {
    let Some(lp) = params["local_path"].as_str() else {
        return target(store, params);
    };
    let mp = shared
        .mountpoint
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| err(-32000, "not mounted"))?;
    let abs = std::path::absolute(lp).map_err(|e| err(-32602, e.to_string()))?;
    let rel = abs
        .strip_prefix(&mp)
        .map(Path::to_path_buf)
        .or_else(|_| {
            // Through a symbolic link (e.g. ~/Twake Drive -> the mount point).
            let parent = abs.parent().ok_or(())?;
            let canon = std::fs::canonicalize(parent).map_err(|_| ())?;
            let rel = canon.strip_prefix(&mp).map_err(|_| ())?;
            Ok::<_, ()>(rel.join(abs.file_name().ok_or(())?))
        })
        .map_err(|_| err(-32004, format!("{lp}: not in the Twake Drive folder")))?;
    let mut cur = store
        .node_by_id(twake_core::ROOT_DIR_ID)?
        .ok_or_else(|| err(-32004, "no such item"))?;
    for part in rel.iter() {
        let name = part.to_str().ok_or_else(|| err(-32004, "no such item"))?;
        cur = shared
            .vfs
            .shown_child(store, &cur, name)?
            .ok_or_else(|| err(-32004, "no such item"))?;
    }
    Ok(cur)
}

/// The reverse: path of `n` in the Twake Drive folder, under the names the system shows. `None` without a folder.
fn local_path(store: &Store, shared: &Shared, n: &Node) -> Result<Option<PathBuf>, RpcError> {
    let Some(mut path) = shared.mountpoint.lock().unwrap().clone() else {
        return Ok(None);
    };
    let mut line = store.ancestors(n)?; // the nearest first
    line.insert(0, n.clone());
    for part in line.iter().rev() {
        if part.id != twake_core::ROOT_DIR_ID {
            path.push(shared.vfs.shown_name(store, part)?);
        }
    }
    Ok(Some(path))
}

/// Path in the Twake Drive folder of the item designated as for `item.info`, under the names the system shows.
pub fn shown_at(store: &Store, shared: &Shared, params: &Value) -> Result<PathBuf, RpcError> {
    let n = target_any(store, shared, params)?;
    local_path(store, shared, &n)?.ok_or_else(|| err(-32000, "not mounted"))
}

/// `item.info`: what the office editor (and the Drive window offline, lot 8) needs to know about an item.
fn item_info(store: &Store, shared: &Shared, params: &Value) -> Result<Value, RpcError> {
    let n = target_any(store, shared, params)?;
    let path = store.path_of(&n)?;
    let local_path = local_path(store, shared, &n)?;
    let state = item_state(store, shared, &n)?;
    let lock = shared.edit_lock(&n.id);
    // Lot 8 (Drive window offline): same fields as a `tree.list` entry, plus `available`.
    let pinned = store.is_pinned(&n)?;
    let available = !n.is_dir() && store.is_available(&n)?;
    let mut v = json!({"id": n.id, "rev": n.rev, "path": path, "local_path": local_path,
        "name": n.name, "type": if n.is_dir() { "directory" } else { "file" },
        "size": n.size, "md5": n.md5, "state": state,
        "dir_id": n.parent_id, "mime": n.mime, "mtime": n.mtime, "pinned": pinned, "available": available,
        "edit_lock": lock.map(|l| json!({"since": l.since, "until": l.until})),
        "held_rev": store.held_rev(&n.id)?,
        "keep_fresh_until": store.keep_fresh_until(&n.id)?});
    add_meta(store, &n, &mut v)?;
    Ok(v)
}

/// Name search for the launcher (`search.names {q, limit?, dir?, type?}`): best matches of the
/// whole visible tree, or the children of folder `dir` (browsing), with their local state.
/// Accent-, case- and normalization-insensitive (`twake_core::search`).
fn search_names(store: &Store, shared: &Shared, params: &Value) -> Result<Value, RpcError> {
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
        let mut v = item_json(store, shared, &n)?;
        v["score"] = json!(h.score);
        items.push(v);
    }
    Ok(
        json!({"items": items, "total": r.total, "indexed": r.indexed,
        "took_ms": t0.elapsed().as_secs_f64() * 1000.0}),
    )
}

/// An item of the tree as the launcher shows it (`search.names`, `search.query`).
pub(crate) fn item_json(store: &Store, shared: &Shared, n: &Node) -> Result<Value, RpcError> {
    let path = store.path_of(n)?;
    let local_path = local_path(store, shared, n)?;
    let mut v = json!({"id": n.id, "path": path, "local_path": local_path, "name": n.name,
        "type": if n.is_dir() { "directory" } else { "file" }, "size": n.size, "mime": n.mime,
        "mtime": n.mtime, "dir_id": n.parent_id, "state": item_state(store, shared, n)?,
        "pinned": store.is_pinned(n)?, "available": !n.is_dir() && store.is_available(n)?});
    add_meta(store, n, &mut v)?;
    Ok(v)
}

fn dispatch(
    store: &mut Store,
    shared: &Arc<Shared>,
    conn_id: u64,
    method: &str,
    params: &Value,
    event: &mut dyn FnMut(Value) -> bool,
) -> Result<Value, RpcError> {
    Ok(match method {
        "status" => status_value(store, shared, &mut Kept::default()),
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
                // Byte progress of the upload being sent (streamed body).
                if op.kind == "upload"
                    && let Some((done, _)) = twake_core::transfer::transfers().progress_of(op.ino)
                {
                    o["progress_bytes"] = json!(done);
                }
                v.push(o);
            }
            json!(v)
        }
        // Changes refused for good (`failed`, `sync_error` in the activity): sent again,
        // all of them or the one `id` (after the user fixed the cause).
        "ops.retry" => {
            let n = store.retry_failed_ops(params["id"].as_i64())?;
            if n > 0 {
                shared.wake(Wake::Api);
            }
            json!({"retried": n})
        }
        // A refused change undone instead: the item goes back to the server state, local
        // content that would be lost is uploaded into « Récupérés » (see twake_core::revert).
        "ops.revert" => {
            let id = params["id"]
                .as_i64()
                .ok_or_else(|| err(-32602, "expected \"id\""))?;
            let r = twake_core::revert::revert_op(store, id)?;
            if !r.gone.is_empty() {
                shared.vfs.changed(store, &r.gone);
            }
            shared.wake(Wake::Api);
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
        // server version.
        "drives.refused.cancel" => {
            let sid = params["sharing_id"]
                .as_str()
                .ok_or_else(|| err(-32602, "expected \"sharing_id\""))?;
            let (changes, recovered) = twake_core::recovery::cancel_refused(store, sid)?;
            shared.wake(Wake::Api);
            json!({"cancelled": changes, "recovered": recovered})
        }
        // Shared drives shown inside another drive or a shared folder (P50): the local links
        // of « Drives partagés » (read-only; what a file system without symbolic links, e.g.
        // Windows, turns into shortcuts). `target_path`: null while the target is not visible.
        "drives.links" => {
            let mut out = Vec::new();
            for l in store.drive_links()? {
                let target = store.link_target_path(&l)?;
                out.push(json!({
                    "sharing_id": l.sharing_id, "name": l.name,
                    "path": format!("/{}/{}", twake_core::SHARED_DRIVES_DIR_NAME, l.name),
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
        "conflicts.list" => conflicts_list(store, params["all"].as_bool().unwrap_or(false))?,
        "conflicts.resolve" => {
            let id = params["id"]
                .as_i64()
                .ok_or_else(|| err(-32602, "expected \"id\""))?;
            let choice: Resolution = params["choice"]
                .as_str()
                .ok_or_else(|| err(-32602, "expected \"choice\": keep_both | mine | server"))?
                .parse()
                .map_err(|e: twake_core::Error| err(-32602, e.to_string()))?;
            let downloaded = match choice {
                Resolution::Mine => ensure_copy_content(store, shared, id)?,
                _ => None,
            };
            store.resolve_conflict(id, choice, &shared.pending_dir)?;
            if let Some(e) = downloaded.filter(|_| shared.vfs.keeps_contents()) {
                // Nobody else empties the content cache then.
                store.cache_remove(&e.id)?;
                let _ = std::fs::remove_file(e.path);
            }
            shared.wake(Wake::Api);
            json!({"resolved": id})
        }
        "pin" | "unpin" => {
            let n = target_any(store, shared, params)?;
            store.set_pinned(n.ino, method == "pin")?;
            store.log_activity(method, json!({"path": store.path_of(&n)?, "id": n.id}))?;
            shared.wake(Wake::Api);
            json!({"id": n.id, "path": store.path_of(&n)?, "pinned": method == "pin"})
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
                // Timed pause: resumes by itself, unless paused/resumed again meanwhile.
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
        "tree.list" => tree_list(store, params)?,
        "files.query" => files_query(store, params)?,
        "item.info" => item_info(store, shared, params)?,
        "search.names" => search_names(store, shared, params)?,
        "search.query" => crate::search_rpc::query(store, shared, params)?,
        "search.status" => crate::search_rpc::status(shared)?,
        "search.reindex" => crate::search_rpc::reindex(shared, params)?,
        "edit.begin" => {
            let n = target_any(store, shared, params)?;
            if n.is_dir() {
                return Err(err(-32602, "not a file"));
            }
            let lease = params["lease_s"]
                .as_f64()
                .unwrap_or(crate::engine::EDIT_LEASE_S);
            let renewed = shared.edit_lock(&n.id).is_some();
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
            let n = target_any(store, shared, params)?;
            let released = shared.unlock_edit(&n.id);
            let held = store.held_rev(&n.id)?;
            if released {
                tracing::info!(id = %n.id, held = ?held, "edit lock released");
                store.log_activity(
                    "edit_end",
                    json!({"path": store.path_of(&n)?, "id": n.id, "held_rev": held}),
                )?;
            }
            // The engine applies the held server change (if any) at its next cycle (woken now).
            json!({"id": n.id, "released": released, "held_rev": held})
        }
        "cache.keep_fresh" => {
            let n = target_any(store, shared, params)?;
            if n.is_dir() {
                return Err(err(-32602, "not a file"));
            }
            let d = params["duration_s"].as_f64().unwrap_or(KEEP_FRESH_S);
            let until = (d > 0.0).then(|| twake_core::util::now_s() + d.min(KEEP_FRESH_MAX_S));
            store.set_keep_fresh(&n.id, until)?;
            shared.wake(Wake::Api);
            json!({"id": n.id, "until": until})
        }
        "cache.list" => {
            let limit = params["limit"].as_u64().unwrap_or(20).min(500) as usize;
            json!(store.cache_largest(limit)?)
        }
        "cache.evict" => cache_evict(store, shared, params)?,
        "resync" => {
            // Full re-check: the next cycle replays every feed from the start (`_changes`
            // since 0) and the planner compares everything again.
            store.log_activity("resync", json!({}))?;
            store.reset_feeds()?;
            shared.wake(Wake::Api);
            json!({"started": true})
        }
        "settings.get" => json!(Settings::load(store)?),
        "settings.set" => {
            let s = Settings::update(store, params).map_err(|e| err(-32602, e.to_string()))?;
            s.apply_limits();
            let (files, bytes) = if shared.vfs.keeps_contents() {
                (0, 0) // its own to free, within the same limits
            } else {
                shared.cache.evict_policy(store, &s)?
            };
            shared.wake(Wake::Api);
            if let Some(ix) = shared.index.get() {
                ix.wake(); // index_enabled, index_limit_bytes
            }
            let mut v = json!(s);
            v["evicted_files"] = json!(files);
            v["evicted_bytes"] = json!(bytes);
            v
        }
        "" => return Err(err(-32600, "invalid request: no method")),
        other => return shared.vfs.call(store, shared, other, params, event),
    })
}

/// Default and maximum duration of a "keep fresh" mark (`cache.keep_fresh`).
pub const KEEP_FRESH_S: f64 = 7.0 * 86400.0;
pub const KEEP_FRESH_MAX_S: f64 = 90.0 * 86400.0;

/// "Keep mine" needs the content of the conflict copy on this device: download it if it
/// was already uploaded and evicted. Returns what was downloaded.
fn ensure_copy_content(
    store: &mut Store,
    shared: &Shared,
    id: i64,
) -> Result<Option<CacheEntry>, RpcError> {
    let c = store
        .conflict(id)?
        .ok_or_else(|| err(-32004, "no such conflict"))?;
    let copy = store
        .node_by_ino(c.copy_ino)?
        .ok_or_else(|| err(-32000, "conflict copy is gone"))?;
    if store.local_content_path(&copy)?.is_some() {
        return Ok(None);
    }
    let client = shared
        .client
        .as_ref()
        .ok_or_else(|| err(-32003, "offline"))?;
    let e = shared.cache.download(client, &copy)?;
    store.cache_put(&e)?;
    Ok(Some(e))
}

/// Minimal client: one request, one response (or, for `subscribe`, events until EOF).
pub fn call(socket: &Path, method: &str, params: Value, follow: bool) -> anyhow::Result<Value> {
    let mut s = UnixStream::connect(socket).map_err(|e| {
        anyhow::anyhow!(
            "cannot connect to {} ({e}): is the mount running?",
            socket.display()
        )
    })?;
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
