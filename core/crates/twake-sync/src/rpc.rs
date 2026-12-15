//! Local service API: JSON-RPC 2.0 over a Unix socket (`<data-dir>/twake-sync.sock`, mode
//! 600, one JSON object per line), for the Electron UI and the CLI. Documented in
//! `core/README.md` (« API locale du service »).
//!
//! Methods: `status`, `activity`, `ops.list`, `conflicts.list`, `conflicts.resolve`, `pin`,
//! `unpin`, `pause`, `resume`, `settings.get`, `settings.set`, `subscribe` (then the server
//! pushes `event` notifications: `{"type": "activity", ...}` and `{"type": "status", ...}`).

use crate::engine::{Shared, Wake};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use twake_core::planner::Resolution;
use twake_core::settings::Settings;
use twake_core::store::{Node, Store};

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
            for conn in listener.incoming() {
                let Ok(conn) = conn else { continue };
                let shared = shared.clone();
                std::thread::spawn(move || {
                    if let Err(e) = handle(conn, &shared) {
                        tracing::debug!("rpc connection closed: {e}");
                    }
                });
            }
        })?;
    Ok(())
}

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

fn handle(conn: UnixStream, shared: &Arc<Shared>) -> std::io::Result<()> {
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
        let resp = match dispatch(&mut store, shared, &method, &params) {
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
        let st = status_value(store, shared);
        let key = json!([
            st["state"],
            st["pending_ops"],
            st["conflicts"],
            st["offline"],
            st["paused"],
            st["transfer"],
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
        o.insert("paused".into(), json!(paused));
        o.insert("offline".into(), json!(shared.net.recently_offline()));
        o.insert("metered".into(), json!(shared.net.metered()));
        o.insert(
            "prefetch_suspended".into(),
            json!(shared.prefetch_suspended.load(Ordering::Relaxed)),
        );
        o.insert(
            "kernel_cache".into(),
            json!({"known_inodes": shared.kernel.known(),
                "notifications": shared.kernel.sent.load(Ordering::Relaxed)}),
        );
        if paused {
            o.insert("state".into(), json!("paused"));
            if let Some(u) = shared.figures.lock().unwrap().get("paused_until") {
                o.insert("paused_until".into(), u.clone());
            }
        } else if shared.net.os_down() {
            o.insert("state".into(), json!("offline"));
        }
        let (pinned_roots, pinned_files) = store.pinned_counts().unwrap_or((0, 0));
        o.insert("pinned_roots".into(), json!(pinned_roots));
        o.insert("pinned_files".into(), json!(pinned_files));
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
    for c in store.children(&dir.id)? {
        if !c.is_dir() && !with_files {
            continue;
        }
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
            let avail = store.is_available(&c)?;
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

/// One visible item by id or Drive path (`item.info`): same fields as a `tree.list` entry, plus
/// `available` (content readable offline). The Windows service has its own `item.info`.
fn item_info(store: &Store, params: &Value) -> Result<Value, RpcError> {
    let n = target(store, params)?;
    let pinned = store.is_pinned(&n)?;
    let available = !n.is_dir() && store.is_available(&n)?;
    let state = if n.local_content || n.is_tmp() {
        "pending"
    } else if pinned {
        "pinned"
    } else if available {
        "cached"
    } else {
        "online"
    };
    let kind = if n.is_dir() { "directory" } else { "file" };
    let path = store.path_of(&n)?;
    Ok(
        json!({"id": n.id, "path": path, "name": n.name, "type": kind,
        "size": n.size, "dir_id": n.parent_id, "rev": n.rev, "md5": n.md5, "mime": n.mime,
        "mtime": n.mtime, "pinned": pinned, "available": available, "state": state}),
    )
}

/// Frees the space used by an item (`cache.evict {path | id}`, Nautilus « Libérer de
/// l'espace »): removes its "always available" flag, then its cached contents (files below a
/// folder). `{all: true}`: every cached content that is not pinned. Contents waiting to be
/// sent are never in the cache (pending folder).
fn cache_evict(store: &Store, shared: &Shared, params: &Value) -> Result<Value, RpcError> {
    let entries = if params["all"].as_bool() == Some(true) {
        store
            .cache_eviction_candidates(usize::MAX >> 1)?
            .into_iter()
            .map(|e| (e.id, e.path, e.size))
            .collect::<Vec<_>>()
    } else {
        let n = target(store, params)?;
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
        store.cache_entries_under(&n.id)?
    };
    let (mut files, mut bytes) = (0u64, 0u64);
    for (id, path, size) in entries {
        if let Some(p) = store.cache_remove(&id)? {
            let _ = std::fs::remove_file(p);
        } else {
            let _ = std::fs::remove_file(path);
        }
        files += 1;
        bytes += size;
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

fn dispatch(
    store: &mut Store,
    shared: &Arc<Shared>,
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
            if choice == Resolution::Mine {
                ensure_copy_content(store, shared, id)?;
            }
            store.resolve_conflict(id, choice, &shared.pending_dir)?;
            shared.wake(Wake::Api);
            json!({"resolved": id})
        }
        "pin" | "unpin" => {
            let n = target(store, params)?;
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
        "item.info" => item_info(store, params)?,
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
            let (files, bytes) = shared.cache.evict_policy(store, &s)?;
            shared.wake(Wake::Api);
            let mut v = json!(s);
            v["evicted_files"] = json!(files);
            v["evicted_bytes"] = json!(bytes);
            v
        }
        "" => return Err(err(-32600, "invalid request: no method")),
        other => return Err(err(-32601, format!("method not found: {other}"))),
    })
}

/// "Keep mine" needs the content of the conflict copy on this device: download it if it
/// was already uploaded and evicted.
fn ensure_copy_content(store: &mut Store, shared: &Shared, id: i64) -> Result<(), RpcError> {
    let c = store
        .conflict(id)?
        .ok_or_else(|| err(-32004, "no such conflict"))?;
    let copy = store
        .node_by_ino(c.copy_ino)?
        .ok_or_else(|| err(-32000, "conflict copy is gone"))?;
    if store.local_content_path(&copy)?.is_some() {
        return Ok(());
    }
    let client = shared
        .client
        .as_ref()
        .ok_or_else(|| err(-32003, "offline"))?;
    let e = shared.cache.download(client, &copy)?;
    store.cache_put(&e)?;
    Ok(())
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
