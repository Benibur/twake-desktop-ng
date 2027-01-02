//! What the extension and the supervisor ask: methods `fp.*` of the local API.
//!
//! | Method | Parameters | Answer |
//! |---|---|---|
//! | `fp.item` | `id` | the item ([`crate::item::json`]) |
//! | `fp.children` | `id` or `"trash"`, `after`, `limit` | `items`, `next` (null at the end) |
//! | `fp.anchor` | | `anchor` |
//! | `fp.changes` | `anchor`, `limit` | `items`, then `deleted`, `anchor`, `more` |
//! | `fp.fetch` | `id` | `item`, `path` (a file of the exchange folder, given away); events `{done, total}` |
//! | `fp.create` | `template`, `parent`, `name`, `dir`, `path`, `link`, attributes | `item`, or null (no content, nothing to match); `fetch` |
//! | `fp.modify` | `id`, `fields`, `parent`, `name`, `path`, `base`, attributes | `item` as it is now; `fetch` |
//! | `fp.delete` | `id`, `recursive`, `base`, `meta` | |
//! | `fp.evictable` | `items`: numbers of all the files downloaded and folders opened | `evict`: files to free, least recently opened first |
//! | `fp.watch` | | events `{anchor, limits, online}` until the caller leaves; other `limits`: ask `fp.evictable` again |
//! | `fp.folder` | `path`, `enabled` (the user allows it), `error` | |
//! | `fp.show` | an item, designated as for `item.info`; `reveal` | |
//! | `fp.act` | `id`, `action` | |
//!
//! The supervisor alone sees the folder: the application learns from the service where it is (`folder` of `status`) and what
//! it holds (`fp.evictable` lists it, for `cache.list` and the like), and has it open what the user asks for (`fp.show`).
//!
//! `fp.act`: what the user chose in the menu of the Finder. `keep` on this Mac, or `free` it; `open` or `share` in Twake
//! Drive, and `solve` the conflict, in a window of the application. It is given an address
//! `twake-desktop-ng:<action>?account=…`, with the item as the server knows it (`id`, `type`, `dir` its folder, `drive` the
//! shared drive it is in), or the number of the `conflict`.
//!
//! Attributes: `mtime`, `used` (last opening), `exec`, `extra` (JSON object; only the keys given change, null removes one).
//!
//! `base`: version of the content on disk, `meta`: of the rest of the item, empty when the service never gave them. `fetch`:
//! the content on disk is not the one of the answer, to be read again.
//!
//! The rule for a change that cannot be made (read-only item, structure of the account): the answer is the item as it is,
//! and the system puts it back. A content is never lost that way: an edit is always taken, and the engine decides.
//!
//! The system does not tell that a file was renamed over another one, as many applications do to save: it asks to delete
//! that one and, once it has the answer, to rename the first, or to create it. A file that gets the name of one deleted a
//! moment ago is a new version of it, as on Linux: the document keeps its history and its shares ([`MacFs::rename_over`]).
//!
//! When a program renames a file, then writes another one under the first name, the system calls the new one the document, and
//! may forget the renamed file: the service has it looked at again ([`notice`]).
//!
//! The system repeats a request until it is answered, a creation under the same `template`: each step is recorded whole or
//! not at all, and done again when it is missing.

use crate::contents::{clone_here, notice};
use crate::item::{self, fixed};
use crate::names::{before_trash, ignored, trash_name};
use crate::open::{Application, Opener};
use serde_json::{Map, Value, json};
use std::cell::RefCell;
use std::collections::HashSet;
use std::fs::File;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use twake_core::names::{local_name, nfc, same_nfc};
use twake_core::replicated_fs::{Anchor, NewContent, Place};
use twake_core::settings::{Settings, free_bytes};
use twake_core::store::{Node, Store};
use twake_core::transfer::{Counting, Direction, transfers};
use twake_core::util::{Md5Writer, now_s};
use twake_core::{Error, ROOT_DIR_ID, SHARED_DRIVES_DIR_ID, TRASH_DIR_ID, drive_of, recovery};
use twake_service::engine::{Shared, Wake};
use twake_service::rpc::{RpcError, cache_evict, err, pin, shown_at};
use twake_service::vfs::Vfs;

/// Error codes of the methods, besides those of the local API. The extension maps each to the error Apple defines.
pub mod code {
    pub const NO_SUCH_ITEM: i64 = -32004;
    /// The folder where the item goes.
    pub const NO_SUCH_FOLDER: i64 = -32021;
    pub const SERVER_UNREACHABLE: i64 = -32003;
    pub const EXCLUDED: i64 = -32020;
    pub const DELETION_REJECTED: i64 = -32022;
    pub const NOT_EMPTY: i64 = -32023;
    pub const ANCHOR_EXPIRED: i64 = -32024;
    pub const NOT_AUTHENTICATED: i64 = -32026;
    pub const CANNOT_SYNCHRONIZE: i64 = -32027;
    pub const CANCELLED: i64 = -32028;
    pub const DISK_FULL: i64 = -32029;
    pub const KEPT_BY_FOLDER: i64 = -32030;
}

/// A deletion waits this long before it is sent, to send one for a whole folder (`rm -r`), as on Linux.
const TRASH_HOLD_S: f64 = 1.5;
/// The deletion of a file that another one may replace waits longer: the system names the other one after the answer, up to a
/// second later.
const DELETE_HOLD_S: f64 = 5.0;
/// And as long as this once the other one is there, on the disk or by its name: a busy Mac takes seconds to answer, and its
/// content is still to be read.
const CONTENT_HOLD_S: f64 = 120.0;
/// Attempts of a download cut in the middle, or refused by a server in trouble, as for the content cache.
const DOWNLOAD_ATTEMPTS: u32 = 3;
/// An exchange file this old belongs to nobody any more: the process that was to take it is gone.
const ABANDONED: Duration = Duration::from_secs(3600);
/// Time the supervisor may take to list the downloaded files: one that came meanwhile may be missing from its list.
const LISTING_S: f64 = 60.0;
/// Emptying the trash makes one request for each item: they belong together as long as this does not go by between two.
const EMPTYING_S: f64 = 60.0;

type Answer = Result<Value, RpcError>;
type Event<'a> = &'a mut dyn FnMut(Value) -> bool;

/// What the Mac's side is told about: the last change of the tree, and what [`MacFs::evictable`] goes by.
#[derive(Clone, PartialEq)]
struct News {
    anchor: String,
    /// Those of the Preferences.
    limits: [u64; 3],
    /// Number of times the user asked to free something.
    asked: u64,
}

impl News {
    fn new(anchor: Anchor, s: &Settings, asked: u64) -> Self {
        Self {
            anchor: anchor.to_string(),
            limits: [s.cache_limit_bytes, s.min_free_bytes, s.evict_after_days],
            asked,
        }
    }

    /// The caller only looks at whether `limits` has changed.
    fn told(&self, online: bool) -> Value {
        let [size, free, days] = self.limits;
        json!({"anchor": self.anchor, "limits": [size, free, days, self.asked], "online": online})
    }
}

pub struct MacFs {
    exchange: PathBuf,
    pending: PathBuf,
    /// Connection used after each engine cycle.
    store: Mutex<Store>,
    news: Mutex<News>,
    /// `news` changed.
    changed: Condvar,
    next: AtomicU64,
    /// Items (server ids) the user asked to free, until the supervisor takes them.
    to_free: Mutex<HashSet<String>>,
    /// What the supervisor says of the folder; null as long as it said nothing.
    folder: Mutex<Value>,
    /// When an item last left the trash for good.
    emptied: Mutex<f64>,
    opener: Opener,
    /// None when the service runs on its own.
    pub application: Option<Application>,
}

fn no_such(what: impl std::fmt::Display) -> RpcError {
    err(code::NO_SUCH_ITEM, format!("no such item: {what}"))
}

/// Core error, with the codes the extension understands.
fn fault(e: Error) -> RpcError {
    let c = match &e {
        Error::NotFound(_) => code::NO_SUCH_ITEM,
        e if e.is_network() || e.is_unavailable() || matches!(e, Error::Interrupted(_)) => {
            code::SERVER_UNREACHABLE
        }
        e if e.is_auth() => code::NOT_AUTHENTICATED,
        e if e.is_disk_full() => code::DISK_FULL,
        _ => -32000,
    };
    err(c, e.to_string())
}

fn ino_of(v: &Value) -> Result<u64, RpcError> {
    v.as_u64()
        .ok_or_else(|| err(-32602, format!("item number expected, got {v}")))
}

/// In the trash, on its own or with a folder.
fn in_trash(store: &Store, n: &Node) -> Result<bool, RpcError> {
    if n.trashed {
        return Ok(true);
    }
    let above = store.ancestors(n).map_err(fault)?;
    Ok(above.iter().any(|a| a.trashed || a.id == TRASH_DIR_ID))
}

/// Name at Twake of `ino`, named `own` there so far, when the system calls it `name`. The system may only give back the one it
/// shows (with a number, a substitute, or its own form of the accents): the server's stays (ADR 020).
fn called<'a>(store: &Store, ino: u64, own: &'a str, name: &'a str) -> Result<&'a str, RpcError> {
    if same_nfc(&local_name(own), name) {
        store.replica_unnumber(ino).map_err(fault)?;
        return Ok(own);
    }
    let shown = store.replica_name(ino, own).map_err(fault)?;
    Ok(if same_nfc(&shown, name) { own } else { name })
}

/// Where a change puts an item.
enum Target {
    Folder(Box<Node>),
    Trash,
}

fn target(store: &Store, v: &Value) -> Result<Target, RpcError> {
    if v == "trash" {
        return Ok(Target::Trash);
    }
    let ino = ino_of(v)?;
    match store.node_by_ino(ino).map_err(fault)? {
        Some(n) if n.is_dir() && !in_trash(store, &n)? => Ok(Target::Folder(Box::new(n))),
        // The system then creates the folder again, and comes back.
        _ => Err(err(code::NO_SUCH_FOLDER, format!("no such folder: {ino}"))),
    }
}

fn answer(store: &Store, shared: &Shared, ino: u64) -> Result<Value, RpcError> {
    let n = store
        .node_by_ino(ino)
        .map_err(fault)?
        .ok_or_else(|| no_such(ino))?;
    let place = store
        .replica_place(&n)
        .map_err(fault)?
        .ok_or_else(|| no_such(ino))?;
    item::json(store, shared, &n, place).map_err(fault)
}

/// Adds `fetch` to the answer: the Mac has another content on disk (`on_disk`: its version, when known) than the one of
/// the item answered, and must read it again. Otherwise the system takes the bytes it has for that version.
fn with_fetch(mut answer: Value, on_disk: Option<&str>) -> Value {
    let item = &answer["item"];
    let stale = item["dir"] == false && on_disk.is_some_and(|v| item["content"] != v);
    answer["fetch"] = json!(stale);
    answer
}

/// Content received from the extension: a file of the exchange folder, now ours.
struct Received {
    path: PathBuf,
    size: u64,
    md5: String,
}

/// Has `f` written to the disk, before the commit that needs it. [`File::sync_all`] would also wait for the disk to empty
/// its own cache: 4 ms each time, instead of 0.02.
fn flush(f: &File) -> std::io::Result<()> {
    // SAFETY: the descriptor is the one of `f`, open.
    match unsafe { libc::fsync(f.as_raw_fd()) } {
        0 => Ok(()),
        _ => Err(std::io::Error::last_os_error()),
    }
}

impl MacFs {
    /// `store`: a connection of its own. The first pull must be done.
    pub fn new(mut store: Store, pending: PathBuf, exchange: PathBuf) -> Result<Self, Error> {
        std::fs::create_dir_all(&exchange)?;
        store.replica_init()?;
        let news = News::new(store.replica_anchor()?, &Settings::load(&store)?, 0);
        let fs = Self {
            exchange: std::fs::canonicalize(exchange)?,
            pending,
            store: Mutex::new(store),
            news: Mutex::new(news),
            changed: Condvar::new(),
            next: AtomicU64::new(1),
            to_free: Mutex::default(),
            folder: Mutex::default(),
            emptied: Mutex::default(),
            opener: Opener::default(),
            application: None,
        };
        fs.tidy(ABANDONED);
        Ok(fs)
    }

    /// Removes the files of the exchange folder nobody took away.
    fn tidy(&self, older: Duration) {
        let Ok(dir) = std::fs::read_dir(&self.exchange) else {
            return;
        };
        for f in dir.filter_map(|f| f.ok()) {
            // Not the modification date: a clone has the one of the user's file.
            let old = f.metadata().is_ok_and(|m| {
                let at = m.ctime() as f64 + m.ctime_nsec() as f64 / 1e9;
                now_s() - at > older.as_secs_f64()
            });
            if old {
                let _ = std::fs::remove_file(f.path());
            }
        }
    }

    /// Distinguishes the files made by this process.
    fn serial(&self) -> u64 {
        self.next.fetch_add(1, Ordering::Relaxed)
    }

    /// Deletes a file of the pending folder no queued upload needs any more.
    fn discard(&self, store: &Store, path: &str) {
        if !path.is_empty() && !store.path_referenced(path).unwrap_or(true) {
            let _ = std::fs::remove_file(path);
        }
    }

    fn receive(
        &self,
        store: &Store,
        p: &Value,
        event: Event,
    ) -> Result<Option<Received>, RpcError> {
        let Some(path) = p["path"].as_str().map(PathBuf::from) else {
            return Ok(None);
        };
        // The file it replaces must still be there at the end.
        if let (Some(parent), Some(name)) = (p["parent"].as_u64(), p["name"].as_str())
            && let Some(folder) = store.node_by_ino(parent).map_err(fault)?
        {
            store
                .replica_hold_deletion(&folder.id, &nfc(name), CONTENT_HOLD_S)
                .map_err(fault)?;
        }
        // The extension only gives files of the exchange folder: anything else is a bug, not to be moved away.
        if path.parent() != Some(&*self.exchange)
            && path
                .parent()
                .and_then(|d| std::fs::canonicalize(d).ok())
                .as_deref()
                != Some(&*self.exchange)
        {
            return Err(err(-32602, "path outside the exchange folder"));
        }
        let mut read = || -> Result<Received, Error> {
            let mut from = File::open(&path)?;
            let total = from.metadata()?.len();
            let mut to = Md5Writer::new(std::io::sink());
            let mut told = Instant::now();
            let mut buf = vec![0; 1 << 20];
            loop {
                let n = std::io::Read::read(&mut from, &mut buf)?;
                if n == 0 {
                    break;
                }
                to.write_all(&buf[..n])?;
                if told.elapsed() > Duration::from_millis(500) {
                    // The caller may be gone: its content is still the user's work, taken all the same.
                    event(json!({"done": to.written, "total": total}));
                    told = Instant::now();
                }
            }
            flush(&from)?; // here, not in the transaction: it may take a while
            let size = to.written;
            Ok(Received {
                path: path.clone(),
                size,
                md5: to.finish().1,
            })
        };
        read().map(Some).map_err(fault)
    }

    /// Runs `change`, that records `c` as the content of an item. The file of `c` leaves the exchange folder for the pending
    /// one, and is removed when nothing is recorded: the system still has the content, and gives it again.
    fn record<T>(
        &self,
        c: &Received,
        change: impl FnOnce(&NewContent) -> Result<T, Error>,
    ) -> Result<T, RpcError> {
        let placed = RefCell::new(None);
        let place = |ino: u64| {
            // The name the recovery of the pending folder knows (`recovery::reconcile_pending`).
            let name = format!("{ino}-{}-{}", self.serial(), std::process::id());
            let to = self.pending.join(name);
            std::fs::rename(&c.path, &to)?;
            placed.replace(Some(to.clone()));
            flush(&File::open(&to)?)?; // its new place
            Ok(to.to_string_lossy().into_owned())
        };
        let done = change(&NewContent {
            md5: &c.md5,
            size: c.size,
            place: &place,
        });
        if done.is_err()
            && let Some(file) = placed.take()
        {
            let _ = std::fs::remove_file(file);
        }
        done.map_err(fault)
    }

    /// `c` becomes the content of `ino`, and is queued. `base`: version the edit was made on, empty when it is not known.
    fn take(&self, store: &mut Store, ino: u64, base: &str, c: &Received) -> Result<(), RpcError> {
        if let Some(old) = self.record(c, |c| store.replica_save(ino, base, c))? {
            self.discard(store, &old);
        }
        Ok(())
    }

    /// Keeps what this computer alone knows. Absent parameters leave what was there.
    fn attributes(&self, store: &mut Store, ino: u64, p: &Value) -> Result<(), RpcError> {
        let Some(n) = store.node_by_ino(ino).map_err(fault)? else {
            return Ok(());
        };
        let before = store.replica_attrs(&n).map_err(fault)?;
        let mut a = before.clone();
        if let Some(t) = p["mtime"].as_f64() {
            a.mtime = Some(t);
        }
        if let Some(u) = p.get("used") {
            a.last_used = u.as_f64();
        }
        if let Some(new) = p["extra"].as_object() {
            let mut all: Map<String, Value> = a
                .extra
                .as_deref()
                .and_then(|e| serde_json::from_str(e).ok())
                .unwrap_or_default();
            all.extend(new.clone());
            all.retain(|_, v| !v.is_null());
            a.extra = (!all.is_empty()).then(|| Value::Object(all).to_string());
        }
        if a != before {
            store.replica_set_attrs(&n, &a).map_err(fault)?;
        }
        if let Some(x) = p["exec"].as_bool()
            && !n.is_dir()
            && x != n.executable
            && !store.is_read_only(&n).map_err(fault)?
        {
            store.set_local_executable(ino, x).map_err(fault)?;
        }
        Ok(())
    }

    fn create(&self, store: &mut Store, shared: &Arc<Shared>, p: &Value, event: Event) -> Answer {
        let content = self.receive(store, p, event)?;
        let done = self.create_with(store, shared, p, content.as_ref());
        if let Some(c) = &content {
            let _ = std::fs::remove_file(&c.path); // not taken: nothing new in it
        }
        done.map(|v| with_fetch(v, content.as_ref().map(|c| &*c.md5)))
    }

    fn create_with(
        &self,
        store: &mut Store,
        shared: &Arc<Shared>,
        p: &Value,
        content: Option<&Received>,
    ) -> Answer {
        let name = p["name"].as_str().ok_or_else(|| err(-32602, "name?"))?;
        let name = &*nfc(name);
        let dir = p["dir"].as_bool().unwrap_or(false);
        if ignored(name) || p["link"].is_string() {
            return Err(err(code::EXCLUDED, format!("{name}: stays on this Mac")));
        }
        let template = p["template"].as_str().unwrap_or("");
        let trash = p["parent"] == "trash";
        let again = match template {
            "" => None,
            t => store.replica_created_for(t).map_err(fault)?,
        };
        let ino = if let Some(n) = again {
            // The answer did not reach the system, or the service stopped before it.
            if let Some(c) = content
                && n.md5.as_deref() != Some(&c.md5)
            {
                self.take(store, n.ino, "", c)?;
            }
            n.ino
        } else {
            let folder = match target(store, &p["parent"])? {
                Target::Folder(f) => *f,
                // Created and thrown away before the system had time to tell: created at the root, then thrown away.
                Target::Trash => store
                    .node_by_id(ROOT_DIR_ID)
                    .map_err(fault)?
                    .ok_or_else(|| no_such("root"))?,
            };
            if !item::open(store, &folder).map_err(fault)? {
                return Err(err(
                    code::CANNOT_SYNCHRONIZE,
                    format!("{}: read-only folder", folder.name),
                ));
            }
            // An item the system does not know yet has this name.
            if !trash && let Some(n) = store.replica_child(&folder.id, name).map_err(fault)? {
                let same = match (dir, n.is_dir()) {
                    (true, true) => true, // the system merges the two folders
                    (false, false) => content.is_none_or(|c| n.md5.as_deref() == Some(&c.md5)),
                    _ => false,
                };
                if same {
                    self.attributes(store, n.ino, p)?;
                    return Ok(json!({"item": answer(store, shared, n.ino)?}));
                }
                // Otherwise two items have the same name for a moment: the planner keeps both (conflict copy).
            }
            let made = match content {
                _ if dir => store
                    .replica_create(&folder.id, name, template, None, false)
                    .map_err(fault),
                Some(c) => self.record(c, |c| {
                    store.replica_create(&folder.id, name, template, Some(c), !trash)
                }),
                // Found on disk without its content: nothing to match it with.
                None => return Ok(json!({"item": null})),
            };
            let (ino, obsolete) = made.map_err(|e| match e.code {
                code::NO_SUCH_ITEM => err(code::NO_SUCH_FOLDER, e.message), // gone just now
                _ => e,
            })?;
            for path in obsolete {
                self.discard(store, &path);
            }
            ino
        };
        self.attributes(store, ino, p)?;
        if trash {
            self.to_trash(store, ino, name)?;
        }
        tracing::info!(ino, dir, "created on this Mac");
        shared.wake_local();
        Ok(json!({"item": answer(store, shared, ino)?}))
    }

    fn modify(&self, store: &mut Store, shared: &Arc<Shared>, p: &Value, event: Event) -> Answer {
        let content = self.receive(store, p, &mut *event)?;
        let mut done = self.modify_with(store, shared, p, content.as_ref(), event);
        if let Some(c) = &content {
            // Gone: the system removes the file from the disk, with this edit.
            if done.as_ref().is_err_and(|e| e.code == code::NO_SUCH_ITEM)
                && let Err(e) = self.keep(store, shared, p, c)
            {
                done = Err(e);
            }
            let _ = std::fs::remove_file(&c.path);
        }
        let on_disk = content
            .as_ref()
            .map_or(p["base"].as_str(), |c| Some(&c.md5));
        done.map(|v| with_fetch(v, on_disk))
    }

    fn modify_with(
        &self,
        store: &mut Store,
        shared: &Arc<Shared>,
        p: &Value,
        content: Option<&Received>,
        event: Event,
    ) -> Answer {
        let ino = ino_of(&p["id"])?;
        let has = |f: &str| {
            p["fields"]
                .as_array()
                .is_some_and(|a| a.iter().any(|x| x == f))
        };
        let read = |store: &Store| -> Result<Node, RpcError> {
            store
                .node_by_ino(ino)
                .map_err(fault)?
                .ok_or_else(|| no_such(ino))
        };
        let n = read(store)?;
        let name = nfc(p["name"].as_str().unwrap_or(&n.name)).into_owned();
        if has("name") && ignored(&name) {
            return Err(err(code::EXCLUDED, format!("{name}: stays on this Mac")));
        }
        let to = (has("parent") || has("name")).then(|| target(store, &p["parent"]));
        let to = match to {
            // Its folder is gone: with a content to save, saved first (below), elsewhere if need be.
            Some(Err(e)) if content.is_none() => return Err(e),
            Some(Err(_)) => None,
            Some(Ok(t)) => Some(t),
            None => None,
        };
        let left = (to.is_some() && !n.is_dir())
            .then(|| shown_at(store, shared, &json!({"id": n.id})).ok())
            .flatten();
        let mut changed = false;

        if let Some(c) = content {
            if in_trash(store, &n)? && !matches!(p["parent"].as_str(), Some("trash")) {
                // Deleted elsewhere while it was being edited here: the edit wins.
                let folder = match target(store, &p["parent"]) {
                    Ok(Target::Folder(f)) => f.id,
                    _ => recovery::recovered_dir(store, None).map_err(fault)?,
                };
                self.back_from_trash(store, &n, &folder, &name)?;
            }
            if read(store)?.md5.as_deref() != Some(&c.md5) {
                self.take(store, ino, p["base"].as_str().unwrap_or(""), c)?;
                changed = true;
            }
        }

        if let Some(to) = to {
            let n = read(store)?;
            let trashed = in_trash(store, &n)?;
            let locked = fixed(&n) || (!trashed && store.is_read_only(&n).map_err(fault)?);
            match to {
                _ if locked => {} // put back by the answer
                Target::Trash => changed |= self.to_trash(store, ino, &name)?,
                Target::Folder(f) if !item::open(store, &f).map_err(fault)? => {}
                Target::Folder(f) if trashed => {
                    self.back_from_trash(store, &n, &f.id, &name)?;
                    changed = true;
                }
                Target::Folder(f) => {
                    changed |= self.rename_over(store, shared, &n, &f, &name, event)? || {
                        let name = match has("name") {
                            true => called(store, ino, &n.name, &name)?,
                            false => &n.name,
                        };
                        let parent = if has("parent") {
                            Some(f.id.as_str())
                        } else {
                            n.parent_id.as_deref()
                        };
                        match parent {
                            Some(parent)
                                if n.parent_id.as_deref() != Some(parent) || n.name != *name =>
                            {
                                store.local_move(ino, parent, name).map_err(fault)?;
                                true
                            }
                            _ => false,
                        }
                    }
                }
            }
        }
        self.attributes(store, ino, p)?;
        if changed || has("exec") {
            shared.wake_local();
        }
        // Another file may be there now: the one that was the document until this change.
        if let Some(path) = left
            && let Err(e) = notice(&path)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(ino, "another file, where this one was: {e}");
        }
        Ok(json!({"item": answer(store, shared, ino)?}))
    }

    /// Keeps the edit `c` of an item that no longer exists here (deleted by someone else in a shared drive, share
    /// withdrawn): in a new file, at the same place if possible.
    fn keep(
        &self,
        store: &mut Store,
        shared: &Shared,
        p: &Value,
        c: &Received,
    ) -> Result<(), RpcError> {
        if !c.path.exists() {
            return Ok(()); // taken before the item went away: the engine sees to it
        }
        let template = format!("gone-{}", p["id"]);
        let ino = match store.replica_created_for(&template).map_err(fault)? {
            Some(n) => {
                if n.md5.as_deref() != Some(&c.md5) {
                    self.take(store, n.ino, "", c)?;
                }
                n.ino
            }
            None => {
                let name = nfc(p["name"].as_str().unwrap_or("fichier")).into_owned();
                let (folder, name) = match target(store, &p["parent"]) {
                    Ok(Target::Folder(f)) if item::open(store, &f).map_err(fault)? => (f.id, name),
                    _ => {
                        let dir = recovery::recovered_dir(store, None).map_err(fault)?;
                        let name = recovery::recovered_name(store, &dir, &name, false);
                        (dir, name.map_err(fault)?)
                    }
                };
                let made = self.record(c, |c| {
                    store.replica_create(&folder, &name, &template, Some(c), false)
                });
                made?.0
            }
        };
        self.attributes(store, ino, p)?;
        let path = store.node_by_ino(ino).map_err(fault)?;
        let path = path.and_then(|n| store.path_of(&n).ok());
        tracing::warn!(id = %p["id"], ino, "edit of an item that is gone: kept in a new file");
        let _ = store.log_activity(
            "recovered",
            json!({"path": path, "name": p["name"], "size": c.size,
                "reason": "deleted elsewhere while it was being edited here"}),
        );
        shared.wake_local();
        Ok(())
    }

    /// `n` gets `name` in `folder`: when the system has just deleted the file of that name there, `n` becomes a new version of
    /// it. False when there was none, or without the content of `n`: it is only renamed, the other one goes to the trash.
    fn rename_over(
        &self,
        store: &mut Store,
        shared: &Shared,
        n: &Node,
        folder: &Node,
        name: &str,
        event: Event,
    ) -> Result<bool, RpcError> {
        if n.is_dir()
            || !store
                .replica_hold_deletion(&folder.id, name, CONTENT_HOLD_S)
                .map_err(fault)?
        {
            return Ok(false);
        }
        // The engine cannot start to send its content meanwhile.
        let sending = shared.inflight.lock().unwrap();
        let to_send =
            !sending.contains(&n.ino) && store.pending_upload(n.ino).map_err(fault)?.is_some();
        let done = if to_send {
            store
                .replica_replace(n.ino, &folder.id, name, None)
                .map_err(fault)?
        } else {
            drop(sending);
            // Twake has it, or is about to, but in another document.
            let Some(c) = self.own_content(store, shared, n, &folder.id, name, event) else {
                return Ok(false);
            };
            let done = self.record(&c, |c| {
                store.replica_replace(n.ino, &folder.id, name, Some(c))
            });
            let _ = std::fs::remove_file(&c.path); // not taken
            done?
        };
        let Some(obsolete) = done else {
            return Ok(false);
        };
        for path in obsolete {
            self.discard(store, &path);
        }
        tracing::info!(ino = n.ino, "renamed over a file: a new version of it");
        Ok(true)
    }

    /// The content of `n`: the system asks once it has done the change on the disk, where the file is `name` in the folder
    /// `parent_id`. When it is not there, from Twake.
    fn own_content(
        &self,
        store: &Store,
        shared: &Shared,
        n: &Node,
        parent_id: &str,
        name: &str,
        event: Event,
    ) -> Option<Received> {
        let md5 = n.md5.clone()?;
        let path = self
            .exchange
            .join(format!("own-{}-{}", std::process::id(), self.serial()));
        let here = shown_at(store, shared, &json!({"id": parent_id}))
            .is_ok_and(|folder| clone_here(&folder.join(name), &path, n.size, &md5));
        if !here && let Err(e) = self.content(store, shared, n, &path, event) {
            tracing::warn!(ino = n.ino, "renamed over a file, without its content: {e}");
            let _ = std::fs::remove_file(&path);
            return None;
        }
        let _ = File::open(&path).and_then(|f| flush(&f)); // here, not in the transaction
        Some(Received {
            path,
            size: n.size,
            md5,
        })
    }

    /// Puts `ino` in the trash, under the name the system gives it there. False when it already was in it.
    fn to_trash(&self, store: &mut Store, ino: u64, name: &str) -> Result<bool, RpcError> {
        let read = |store: &Store| {
            let n = store.node_by_ino(ino).map_err(fault)?;
            n.ok_or_else(|| no_such(ino))
        };
        let moved = !in_trash(store, &read(store)?)?;
        if moved {
            for path in store.local_trash(ino, TRASH_HOLD_S, true).map_err(fault)? {
                self.discard(store, &path);
            }
            tracing::info!(ino, "to the trash of this Mac");
        }
        let n = read(store)?;
        let mut a = store.replica_attrs(&n).map_err(fault)?;
        a.trash_name = Some(name.to_owned());
        store.replica_set_attrs(&n, &a).map_err(fault)?;
        Ok(moved)
    }

    /// Out of the trash: the item itself, or out of a folder that stays there.
    fn back_from_trash(
        &self,
        store: &mut Store,
        n: &Node,
        parent: &str,
        name: &str,
    ) -> Result<(), RpcError> {
        let given = store.replica_attrs(n).map_err(fault)?.trash_name;
        // The number is the user's when the item had it before it came to the trash of Twake.
        let own = match before_trash(&n.name) {
            own if given
                .as_ref()
                .is_some_and(|g| g.contains(&n.name[own.len()..])) =>
            {
                &n.name
            }
            own => own,
        };
        // The Finder puts an item back by a mere move, under the name it has in the trash (« a 19.28.02.txt » when there
        // was an « a.txt » there already). The server restores its own: that is the one wanted, unless it is taken now.
        let taken = given.is_some()
            && store
                .replica_child(parent, &local_name(own))
                .map_err(fault)?
                .is_some();
        let there =
            given.unwrap_or_else(|| local_name(&trash_name(&n.name, n.is_dir())).into_owned());
        let name = if same_nfc(&there, name) && !taken {
            own
        } else {
            called(store, n.ino, own, name)?
        };
        if !store.local_restore(n.ino, parent, name).map_err(fault)? {
            store.local_move(n.ino, parent, name).map_err(fault)?;
        }
        tracing::info!(ino = n.ino, "taken out of the trash");
        Ok(())
    }

    fn delete(&self, store: &mut Store, shared: &Arc<Shared>, p: &Value) -> Answer {
        let ino = ino_of(&p["id"])?;
        let Some(n) = store.node_by_ino(ino).map_err(fault)? else {
            return Ok(json!({}));
        };
        if in_trash(store, &n)? {
            store.replica_erase(ino).map_err(fault)?; // stays in the Twake trash (ADR 003)
            tracing::info!(ino, "erased from the trash of the Mac");
            // The Finder announces a deletion for good: the application says what happens at Twake.
            let mut last = self.emptied.lock().unwrap();
            let now = now_s();
            if now - *last > EMPTYING_S {
                let _ = store.log_activity("trash_emptied", json!({}));
            }
            *last = now;
            return Ok(json!({}));
        }
        if fixed(&n) || store.is_read_only(&n).map_err(fault)? {
            return Err(err(
                code::DELETION_REJECTED,
                format!("{}: cannot be deleted", n.name),
            ));
        }
        // The user emptied the trash, and the item was restored elsewhere before the system asked: it puts the item back.
        if p["meta"].as_str().is_some_and(item::was_in_trash) {
            tracing::info!(ino, "no longer in the trash: not deleted");
            return Err(err(
                code::DELETION_REJECTED,
                format!("{}: no longer in the trash", n.name),
            ));
        }
        if n.is_dir()
            && !p["recursive"].as_bool().unwrap_or(false)
            && !store.children(&n.id).map_err(fault)?.is_empty()
        {
            return Err(err(code::NOT_EMPTY, format!("{}: not empty", n.name)));
        }
        let base = p["base"].as_str().filter(|b| !b.is_empty() && !n.is_dir());
        // Another file has its place on the disk: the system is about to name that one.
        let replaced = !n.is_dir()
            && shown_at(store, shared, &json!({"id": n.id})).is_ok_and(|path| {
                std::fs::symlink_metadata(path).is_ok_and(|there| there.is_file())
            });
        let own_s = if replaced {
            CONTENT_HOLD_S
        } else {
            DELETE_HOLD_S
        };
        self.remove(store, shared, &n, base, own_s)?;
        tracing::info!(ino, replaced, "deleted on this Mac (to the Twake trash)");
        shared.wake_local();
        Ok(json!({}))
    }

    /// Deletes `n` without going through the Mac's trash: see [`Store::replica_delete`].
    fn remove(
        &self,
        store: &mut Store,
        shared: &Shared,
        n: &Node,
        base: Option<&str>,
        own_s: f64,
    ) -> Result<(), RpcError> {
        // Twake does not have this folder: no deletion there takes along what it holds.
        if n.is_dir() && n.is_tmp() {
            for child in store.children(&n.id).map_err(fault)? {
                self.remove(store, shared, &child, None, DELETE_HOLD_S)?;
            }
        }
        // Never sent, and not being sent: Twake never hears of it. The engine cannot start to send
        // it before its content is gone.
        let sending = shared.inflight.lock().unwrap();
        let Some(n) = store.node_by_ino(n.ino).map_err(fault)? else {
            return Ok(());
        };
        let known = !n.is_tmp() || sending.contains(&n.ino);
        for path in store
            .replica_delete(n.ino, base, known, DELETE_HOLD_S, own_s)
            .map_err(fault)?
        {
            self.discard(store, &path);
        }
        Ok(())
    }

    /// Waits for the engine to read a newer version of `n`.
    fn refreshed(&self, store: &Store, shared: &Shared, n: &Node) -> Result<Node, RpcError> {
        shared.wake(Wake::Api);
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(100));
            match store.node_by_ino(n.ino).map_err(fault)? {
                None => return Err(no_such(n.ino)),
                Some(now) if now.rev != n.rev || now.md5 != n.md5 => return Ok(now),
                Some(_) => {}
            }
        }
        Err(err(
            code::SERVER_UNREACHABLE,
            "the server has another version, not received yet",
        ))
    }

    fn fetch(&self, store: &Store, shared: &Shared, p: &Value, event: Event) -> Answer {
        let ino = ino_of(&p["id"])?;
        let mut n = store
            .node_by_ino(ino)
            .map_err(fault)?
            .filter(|n| !n.is_dir())
            .ok_or_else(|| no_such(ino))?;
        let to = self
            .exchange
            .join(format!("out-{}-{}", std::process::id(), self.serial()));
        let mut attempt = 1;
        loop {
            match self.content(store, shared, &n, &to, event) {
                Ok(()) => {
                    let place = store
                        .replica_place(&n)
                        .map_err(fault)?
                        .ok_or_else(|| no_such(ino))?;
                    store.replica_arrived(ino).map_err(fault)?;
                    let item = item::json(store, shared, &n, place).map_err(fault)?;
                    return Ok(json!({"item": item, "path": to.to_string_lossy()}));
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&to);
                    // Changed on the server since the last pull, or gone.
                    if matches!(e, Error::Integrity { .. } | Error::NotFound(_)) && attempt == 1 {
                        n = self.refreshed(store, shared, &n)?;
                    } else if attempt < DOWNLOAD_ATTEMPTS
                        && (e.is_unavailable() || matches!(e, Error::Interrupted(_)))
                    {
                        let wait = match e.retry_after() {
                            Some(s) => Duration::from_secs(s.min(2)),
                            None => Duration::from_millis(300 * u64::from(attempt)),
                        };
                        std::thread::sleep(wait);
                    } else {
                        if e.is_network() {
                            let _ = store.log_activity(
                                "offline_read",
                                json!({"path": store.path_of(&n).unwrap_or_default(), "id": n.id,
                                    "size": n.size, "message": "Fichier non disponible hors ligne"}),
                            );
                        }
                        tracing::warn!(ino, "content not available: {e}");
                        return Err(
                            if matches!(&e, Error::Io(io) if io.kind() == std::io::ErrorKind::BrokenPipe)
                            {
                                err(code::CANCELLED, "cancelled")
                            } else {
                                fault(e)
                            },
                        );
                    }
                    attempt += 1;
                }
            }
        }
    }

    /// Writes the visible content of `n` into `to`.
    fn content(
        &self,
        store: &Store,
        shared: &Shared,
        n: &Node,
        to: &Path,
        event: Event,
    ) -> Result<(), Error> {
        if n.size == 0 && !n.local_content {
            File::create(to)?;
            return Ok(());
        }
        if let Some(path) = store.local_content_path(n)?
            && std::fs::copy(&path, to).is_ok()
        {
            return Ok(()); // an edit not sent yet (cloned: APFS)
        }
        let client = shared
            .client
            .as_deref()
            .ok_or_else(|| Error::Network("no account".into()))?;
        let transfer = transfers().start_for(Direction::Download, n.size, Some(n.ino));
        let out = Told {
            inner: File::create(to)?,
            event,
            done: 0,
            total: n.size,
            at: Instant::now(),
        };
        let out = Counting {
            inner: out,
            transfer: &transfer,
        };
        let d = client.download(drive_of(&n.feed), &n.id, out)?;
        match &n.remote.md5 {
            Some(expected) if *expected != d.md5 => Err(Error::Integrity {
                expected: expected.clone(),
                actual: d.md5,
            }),
            _ => Ok(()),
        }
    }

    /// Which of the downloaded `items` to free: those the user asked for, then what it takes to respect the Preferences, as
    /// the content cache does on Linux.
    fn evictable(&self, store: &mut Store, shared: &Shared, p: &Value) -> Answer {
        let s = Settings::load(store).map_err(fault)?;
        let now = now_s();
        let items = p["items"].as_array().into_iter().flatten().map(ino_of);
        let items = items.collect::<Result<Vec<u64>, _>>()?;
        store
            .replica_downloaded(&items, now - LISTING_S)
            .map_err(fault)?;
        let anchor = store.replica_anchor().map_err(fault)?.to_string();
        let mut news = self.news.lock().unwrap();
        if news.anchor != anchor {
            news.anchor = anchor; // all of it is told again after an update
            self.changed.notify_all();
        }
        drop(news);
        if let Some(index) = shared.index.get() {
            index.recheck_absent(); // macOS has put in their place the files it had not yet when the indexer looked
        }
        let asked = std::mem::take(&mut *self.to_free.lock().unwrap());
        let mut evict = Vec::new();
        let mut total: u64 = 0;
        let mut can: Vec<(f64, u64, u64)> = Vec::new();
        for ino in items {
            let Some(n) = store.node_by_ino(ino).map_err(fault)? else {
                continue;
            };
            if n.is_dir() {
                continue;
            }
            // Pinned contents do not count in the limit (`Settings::cache_limit_bytes`).
            if store.is_pinned(&n).map_err(fault)? {
                continue;
            }
            // The only copy, or a file the user has to compare with another (see `item::json`).
            let held =
                n.is_tmp() || n.local_content || store.in_open_conflict(ino).map_err(fault)?;
            if !held && asked.contains(&n.id) {
                evict.push(ino);
                continue;
            }
            total += n.size;
            if held {
                continue;
            }
            let used = store.replica_last_use(ino).map_err(fault)?;
            can.push((used, ino, n.size));
        }
        can.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut free = free_bytes(&self.pending).unwrap_or(u64::MAX);
        let old = now - s.evict_after_days as f64 * 86400.0;
        for (used, ino, size) in can {
            let stale = s.evict_after_days > 0 && used < old;
            if !(stale || total > s.cache_limit_bytes || free < s.min_free_bytes) {
                break;
            }
            total -= size;
            free = free.saturating_add(size);
            evict.push(ino);
        }
        if !evict.is_empty() {
            // The next list has those the system refuses to free (open files).
            store.replica_freed(&evict).map_err(fault)?;
        }
        Ok(json!({"evict": evict}))
    }

    /// What the supervisor knows of the folder: macOS chooses its path, and the user allows it in the Settings.
    fn set_folder(&self, shared: &Shared, p: &Value) -> Answer {
        let enabled = p["enabled"] == true;
        let folder = json!({"path": p["path"], "enabled": enabled, "error": p["error"]});
        let path = p["path"].as_str().filter(|_| enabled).map(PathBuf::from);
        *shared.mountpoint.lock().unwrap() = path;
        let mut known = self.folder.lock().unwrap();
        if *known != folder {
            tracing::info!(%folder, "folder");
            *known = folder;
        }
        Ok(json!({}))
    }

    /// The Finder shows its menu for the item as macOS last read it: it may have changed since.
    fn act(&self, store: &Store, shared: &Shared, p: &Value) -> Answer {
        let ino = ino_of(&p["id"])?;
        let n = store.node_by_ino(ino).map_err(fault)?;
        let n = n.ok_or_else(|| no_such(ino))?;
        let action = p["action"].as_str().unwrap_or("");
        let about = match action {
            "keep" => return pin(store, shared, &n, true),
            "free" => {
                let above = store.ancestors(&n).map_err(fault)?;
                if above.iter().any(|a| a.pinned) {
                    return Err(err(code::KEPT_BY_FOLDER, "kept on this Mac by a folder"));
                }
                return cache_evict(store, shared, &json!({"id": n.id}));
            }
            "open" | "share" => {
                let kind = if n.is_dir() { "directory" } else { "file" };
                let dir = n
                    .parent_id
                    .as_deref()
                    .filter(|d| *d != SHARED_DRIVES_DIR_ID);
                let (dir, drive) = (dir.unwrap_or(""), drive_of(&n.feed).unwrap_or(""));
                format!("&id={}&type={kind}&dir={dir}&drive={drive}", n.id)
            }
            "solve" => {
                let open = store.conflicts(true).map_err(fault)?;
                let this = open
                    .iter()
                    .find(|c| [c.orig_ino, c.copy_ino].contains(&ino));
                // None: settled meanwhile. The window says so.
                this.map_or(String::new(), |c| format!("&conflict={}", c.id))
            }
            _ => return Err(err(-32602, format!("unknown action: {action:?}"))),
        };
        let app = self.application.as_ref();
        let app = app.ok_or_else(|| err(-32000, "no application around the service"))?;
        let address = format!("twake-desktop-ng:{action}?account={}{about}", app.account);
        let told = self.opener.tell(&app.path, &address);
        told.map(|()| json!({})).map_err(|e| err(-32000, e))
    }

    /// Tells the caller what the system should look at, until it leaves.
    fn watch(&self, shared: &Shared, event: Event) -> Answer {
        let mut told: Option<(News, bool)> = None;
        let mut at = Instant::now();
        loop {
            let news = self.news.lock().unwrap();
            let now = (news.clone(), !shared.net.recently_offline());
            if told.as_ref() != Some(&now) || at.elapsed() > Duration::from_secs(20) {
                drop(news);
                if !event(now.0.told(now.1)) {
                    return Ok(json!({}));
                }
                told = Some(now);
                at = Instant::now();
                continue;
            }
            let _ = self
                .changed
                .wait_timeout(news, Duration::from_millis(500))
                .unwrap();
        }
    }
}

/// Tells the caller how far a download is, and stops it when the caller is gone.
struct Told<'a, 'b> {
    inner: File,
    event: &'a mut (dyn FnMut(Value) -> bool + 'b),
    done: u64,
    total: u64,
    at: Instant,
}

impl Write for Told<'_, '_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.done += n as u64;
        if self.at.elapsed() > Duration::from_millis(100) {
            self.at = Instant::now();
            if !(self.event)(json!({"done": self.done, "total": self.total})) {
                return Err(std::io::ErrorKind::BrokenPipe.into());
            }
        }
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl Vfs for MacFs {
    fn changed(&self, _store: &Store, _gone: &[u64]) {
        let mut store = self.store.lock().unwrap();
        let now = store
            .replica_refresh()
            .and_then(|anchor| Ok((anchor, Settings::load(&store)?)));
        match now {
            Ok((anchor, settings)) => {
                let mut news = self.news.lock().unwrap();
                let now = News::new(anchor, &settings, news.asked);
                if *news != now {
                    *news = now;
                    self.changed.notify_all();
                }
            }
            Err(e) => tracing::error!("changes not told to the system: {e}"),
        }
        drop(store);
        self.tidy(ABANDONED);
    }

    fn figures(&self) -> Map<String, Value> {
        let mut figures = Map::new();
        // The application restarts the service by stopping it: the supervisor starts it again.
        figures.insert("pid".into(), json!(std::process::id()));
        figures.insert("folder".into(), self.folder.lock().unwrap().clone());
        figures
    }

    fn keeps_contents(&self) -> bool {
        true
    }

    fn free(&self, ids: &[String]) {
        self.to_free.lock().unwrap().extend(ids.iter().cloned());
        self.news.lock().unwrap().asked += 1;
        self.changed.notify_all();
    }

    fn shown_name(&self, store: &Store, n: &Node) -> Result<String, Error> {
        store.replica_name(n.ino, &n.name)
    }

    fn shown_child(&self, store: &Store, dir: &Node, name: &str) -> Result<Option<Node>, Error> {
        store.replica_child(&dir.id, name)
    }

    fn call(
        &self,
        store: &mut Store,
        shared: &Arc<Shared>,
        method: &str,
        p: &Value,
        event: &mut dyn FnMut(Value) -> bool,
    ) -> Answer {
        let done = self.dispatch(store, shared, method, p, event);
        if let Err(e) = &done
            && (e.code == -32000 || e.code <= -32600)
        {
            tracing::error!(method, "{}", e.message); // unexpected: the system tries again, and tells nobody
        }
        done
    }
}

impl MacFs {
    fn dispatch(
        &self,
        store: &mut Store,
        shared: &Arc<Shared>,
        method: &str,
        p: &Value,
        event: Event,
    ) -> Answer {
        let limit = p["limit"].as_u64().unwrap_or(500).clamp(1, 5000) as usize;
        match method {
            "fp.item" => Ok(json!({"item": answer(store, shared, ino_of(&p["id"])?)?})),
            "fp.children" => {
                let place = match &p["id"] {
                    v if v == "trash" => Place::Trash,
                    v => Place::Folder(ino_of(v)?),
                };
                let after = p["after"].as_u64().unwrap_or(0);
                let rows = store.replica_children(place, after, limit).map_err(fault)?;
                let next = (rows.len() == limit).then(|| rows.last().map(|n| n.ino));
                let items = rows
                    .iter()
                    .map(|n| item::json(store, shared, n, place))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(fault)?;
                Ok(json!({"items": items, "next": next.flatten()}))
            }
            "fp.anchor" => {
                Ok(json!({"anchor": store.replica_anchor().map_err(fault)?.to_string()}))
            }
            "fp.changes" => {
                let from: Anchor = p["anchor"]
                    .as_str()
                    .unwrap_or("")
                    .parse()
                    .map_err(|_| err(code::ANCHOR_EXPIRED, "not an anchor"))?;
                let c = store
                    .replica_changes(&from, limit)
                    .map_err(fault)?
                    .ok_or_else(|| err(code::ANCHOR_EXPIRED, "anchor too old"))?;
                let items = c
                    .updated
                    .iter()
                    .map(|(n, place)| item::json(store, shared, n, *place))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(fault)?;
                Ok(
                    json!({"items": items, "deleted": c.deleted, "anchor": c.anchor.to_string(),
                    "more": c.more}),
                )
            }
            "fp.fetch" => self.fetch(store, shared, p, event),
            "fp.create" => self.create(store, shared, p, event),
            "fp.modify" => self.modify(store, shared, p, event),
            "fp.delete" => self.delete(store, shared, p),
            "fp.evictable" => self.evictable(store, shared, p),
            "fp.watch" => self.watch(shared, event),
            "fp.folder" => self.set_folder(shared, p),
            "fp.show" => {
                let path = shown_at(store, shared, p)?;
                let opened = self.opener.open(&path, p["reveal"] == true);
                opened.map(|()| json!({})).map_err(|e| err(-32000, e))
            }
            "fp.act" => self.act(store, shared, p),
            _ => Err(err(-32601, format!("method not found: {method}"))),
        }
    }
}

#[cfg(test)]
mod tests;
