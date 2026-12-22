//! Sync engine of the Windows adapter: one thread, one cycle at a time.
//!
//! Cycle: **scan** (disk vs local base → store ops), **pull** (changes feed → store),
//! **apply** (store vs local base → placeholders created/moved/updated/removed),
//! **push** (ops → server), again pull + apply while something was pushed (our echoes),
//! then **finalize** (confirmed local changes → placeholders marked in sync).
//!
//! Local changes do not go through the provider (they are plain NTFS operations): they are
//! found by comparing the disk with the local base (`vfs.db`):
//! - a placeholder carries its `ino` in its identity, which survives renames and moves (the
//!   NTFS file id is kept by a rename): found at another path ⇒ rename/move;
//! - a placeholder that Windows marks *not in sync* ⇒ content modified;
//! - a regular (non-placeholder) file where the base has an item ⇒ "atomic save" (temp file
//!   renamed over the original) ⇒ new version of that item;
//! - a regular file/directory elsewhere ⇒ created; it is converted into a placeholder;
//! - an item of the base missing for longer than [`DELETE_GRACE_S`] ⇒ deleted (Twake trash);
//!   at once (after [`REMOVED_SETTLE`]) when the watcher reported its path as removed (deleted, or
//!   moved out of the sync root, e.g. to the Recycle Bin).
//!
//! After each pull the planner of `twake-core` runs (same rules as `twake-sync`): a content
//! conflict makes a conflict copy of the local version, which is then placed on disk
//! ([`Engine::place_conflict_copies`]). Office editor integration (ADR 016, as in
//! `twake-sync`): **edit locks** (`edit.begin` / `edit.end`) hold back server changes to a file
//! open in the local editor; **keep fresh** marks (`cache.keep_fresh`) hydrate at once the new
//! server versions of recently edited documents.

use super::cf;
use super::local::{Item, LocalDb};
use anyhow::Result;
use std::collections::{HashMap, HashSet, VecDeque};
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use twake_core::api::Client;
use twake_core::editlock::{EditLock, EditLocks};
use twake_core::store::{Node, Store, TMP_ID_PREFIX};
use twake_core::util::Md5Writer;
use twake_core::{ROOT_DIR_ID, ops, sync};
use windows::Win32::Storage::CloudFilters::CF_PIN_STATE_UNSPECIFIED;

/// An item missing from disk is trashed only if still missing after this delay: editors
/// that save by "rename original away, rename temp into place" are not seen as deletions.
pub const DELETE_GRACE_S: i64 = 3;
/// An item whose path the watcher reported as removed (FILE_ACTION_REMOVED: deleted, or moved
/// out of the sync root) is trashed once the notification is this old, without the grace above:
/// long enough for the "delete original, rename temp into place" saves (milliseconds apart),
/// whose temp file then sits at the item's path (new version, not a deletion).
pub const REMOVED_SETTLE: Duration = Duration::from_millis(300);
/// Removal notifications older than this are forgotten.
const REMOVED_KEEP: Duration = Duration::from_secs(10);
/// Files written less than this long ago are left for the next scan (copy in progress).
const SETTLE: Duration = Duration::from_millis(1000);

/// Why the engine wakes up.
pub enum Wake {
    Local,
    Realtime(twake_core::realtime::Signal),
    /// JSON-RPC request (pause/resume, pin, resync…).
    Api,
}

/// State shared by the engine and the JSON-RPC server (`rpc.rs`).
pub struct Shared {
    pub root: PathBuf,
    pub db_path: PathBuf,
    pub local_path: PathBuf,
    pub paused: AtomicBool,
    /// Incremented at each pause/resume: a timed pause only resumes its own pause.
    pub pause_gen: AtomicU64,
    /// Last status written by the engine (JSON object, states of the app's contract).
    pub status: Mutex<serde_json::Value>,
    /// Figures merged into the status: `last_sync_at`, `offline_since`, `quota`, `items`,
    /// `paused_until`.
    pub figures: Mutex<serde_json::Value>,
    pub offline_since: Arc<AtomicI64>,
    /// Files being hydrated by "Always keep on this device".
    pub hydrating: Arc<Mutex<HashSet<PathBuf>>>,
    /// Edit locks of the office editor (server id -> lease).
    pub edit_locks: EditLocks,
    tx: Mutex<Option<Sender<Wake>>>,
    /// Local scans (started, finished): lets an RPC wait for a scan that started after it
    /// ([`Shared::wait_fresh_scan`]).
    scans: Mutex<(u64, u64)>,
    scans_cv: Condvar,
    /// Paths (relative, `/`-separated, lowercase) reported removed by the watcher, and when.
    removed: Mutex<HashMap<String, Instant>>,
}

impl Shared {
    pub fn new(
        root: PathBuf,
        db_path: PathBuf,
        local_path: PathBuf,
        offline_since: Arc<AtomicI64>,
    ) -> Self {
        Self {
            root,
            db_path,
            local_path,
            paused: AtomicBool::new(false),
            pause_gen: AtomicU64::new(0),
            status: Mutex::new(serde_json::json!({"state": "starting"})),
            figures: Mutex::new(serde_json::json!({})),
            offline_since,
            hydrating: Arc::new(Mutex::new(HashSet::new())),
            edit_locks: EditLocks::default(),
            tx: Mutex::new(None),
            scans: Mutex::new((0, 0)),
            scans_cv: Condvar::new(),
            removed: Mutex::new(HashMap::new()),
        }
    }

    /// Records paths the watcher reported as removed from the sync root (relative paths).
    pub fn note_removed(&self, rels: impl IntoIterator<Item = String>) {
        let now = Instant::now();
        let mut m = self.removed.lock().unwrap();
        for r in rels {
            m.insert(r.replace('\\', "/").to_lowercase(), now);
        }
    }

    /// How long ago `rel` (or one of its parent folders) was reported removed, if it was.
    fn removed_ago(&self, rel: &str) -> Option<Duration> {
        let m = self.removed.lock().unwrap();
        if m.is_empty() {
            return None;
        }
        let rel = rel.to_lowercase();
        let mut p = rel.as_str();
        loop {
            if let Some(t) = m.get(p) {
                return Some(t.elapsed());
            }
            p = &p[..p.rfind('/')?];
        }
    }

    fn prune_removed(&self) {
        self.removed
            .lock()
            .unwrap()
            .retain(|_, t| t.elapsed() < REMOVED_KEEP);
    }

    /// Called by the engine around each local scan.
    fn scan_started(&self) -> u64 {
        let mut g = self.scans.lock().unwrap();
        g.0 += 1;
        g.0
    }

    fn scan_finished(&self, n: u64) {
        let mut g = self.scans.lock().unwrap();
        g.1 = g.1.max(n);
        self.scans_cv.notify_all();
    }

    /// Wakes the engine and waits (at most `timeout`) for a local scan that STARTED after
    /// this call: what was just written in the sync root (Drive window offline, editor) is
    /// then in the store. False on timeout.
    pub fn wait_fresh_scan(&self, timeout: Duration) -> bool {
        let target = self.scans.lock().unwrap().0 + 1;
        self.wake(Wake::Api);
        let deadline = Instant::now() + timeout;
        let mut g = self.scans.lock().unwrap();
        while g.1 < target {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            g = self.scans_cv.wait_timeout(g, left).unwrap().0;
        }
        true
    }

    pub fn set_sender(&self, tx: Sender<Wake>) {
        *self.tx.lock().unwrap() = Some(tx);
    }

    pub fn wake(&self, w: Wake) {
        if let Some(tx) = self.tx.lock().unwrap().as_ref() {
            let _ = tx.send(w);
        }
    }

    /// Sets (or removes, with `Value::Null`) one of the UI figures.
    pub fn set_figure(&self, key: &str, v: serde_json::Value) {
        let mut f = self.figures.lock().unwrap();
        if let Some(o) = f.as_object_mut() {
            if v.is_null() {
                o.remove(key);
            } else {
                o.insert(key.into(), v);
            }
        }
    }

    /// Takes or renews the edit lock of `id` on behalf of RPC connection `conn`.
    pub fn lock_edit(&self, id: &str, conn: u64, lease_s: f64) -> EditLock {
        self.edit_locks.lock(id, conn, lease_s)
    }

    /// Releases the edit lock of `id` (true if there was one); the engine then applies the
    /// server change held back meanwhile.
    pub fn unlock_edit(&self, id: &str) -> bool {
        let had = self.edit_locks.unlock(id);
        if had {
            self.wake(Wake::Api);
        }
        had
    }

    /// The RPC connection `conn` closed (editor gone): its locks go with it.
    pub fn unlock_conn(&self, conn: u64) {
        let n = self.edit_locks.unlock_conn(conn);
        if n > 0 {
            tracing::info!(
                conn,
                locks = n,
                "RPC connection closed: edit locks released"
            );
            self.wake(Wake::Api);
        }
    }

    /// Absolute path of a path relative to the sync root (`/`-separated).
    pub fn abs(&self, rel: &str) -> PathBuf {
        if rel.is_empty() {
            return self.root.clone();
        }
        self.root.join(rel.replace('/', "\\"))
    }
}

pub struct Engine {
    pub root: PathBuf,
    pub client: Option<Arc<Client>>,
    pub store: Store,
    pub local: LocalDb,
    pub work_dir: PathBuf,
    pub status_path: PathBuf,
    pub offline_since: Arc<AtomicI64>,
    pub poll: Duration,
    pub custom_states: bool,
    pub hydrating: Arc<Mutex<HashSet<PathBuf>>>,
    pub shared: Arc<Shared>,
    work_counter: u64,
    /// Custom state currently shown per ino (None entries are not stored).
    shown: HashMap<u64, &'static str>,
    warned_names: HashSet<u64>,
}

#[derive(Default)]
struct Scan {
    seen: HashSet<u64>,
    changed: bool,
    retry: bool,
    moves: Vec<(u64, String, String, String, PathBuf)>,
    modified: Vec<(u64, PathBuf)>,
    replaced: Vec<(u64, PathBuf)>,
    hydrate: Vec<PathBuf>,
    dehydrate: Vec<PathBuf>,
}

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Temporary/system files never synced (Office, LibreOffice, Explorer…).
pub fn ignored(name: &str) -> bool {
    let l = name.to_lowercase();
    l.starts_with("~$")
        || l.starts_with(".~lock.")
        || l.ends_with(".tmp")
        || l.ends_with('~')
        || l == "desktop.ini"
        || l == "thumbs.db"
        || l == ".ds_store"
}

/// Names Windows cannot hold (the node stays online only, never "deleted locally").
pub fn valid_windows_name(name: &str) -> bool {
    if name.is_empty() || name.ends_with(' ') || name.ends_with('.') {
        return false;
    }
    if name.chars().any(|c| {
        (c as u32) < 32 || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
    }) {
        return false;
    }
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"];
    !(reserved.contains(&stem.as_str())
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit()))
}

fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_owned()
    } else {
        format!("{dir}/{name}")
    }
}

fn is_under(rel: &str, dir: &str) -> bool {
    rel.len() > dir.len() && rel.starts_with(dir) && rel.as_bytes()[dir.len()] == b'/'
}

/// md5 (server format) of a local file, streamed.
pub fn file_md5(path: &Path) -> std::io::Result<(String, u64)> {
    let mut f = std::fs::File::open(path)?;
    let mut w = Md5Writer::new(std::io::sink());
    std::io::copy(&mut f, &mut w)?;
    let n = w.written;
    Ok((w.finish().1, n))
}

/// Recursive delete that never follows reparse points (placeholder directories are ones).
fn remove_tree(path: &Path) -> std::io::Result<()> {
    for e in std::fs::read_dir(path)? {
        let e = e?;
        let md = e.metadata()?;
        if md.file_attributes() & cf::ATTR_DIRECTORY != 0 {
            remove_tree(&e.path())?;
        } else {
            std::fs::remove_file(e.path())?;
        }
    }
    std::fs::remove_dir(path)
}

/// True if `dir` holds something not yet sent: a regular file or a placeholder not in sync.
fn has_local_changes(dir: &Path) -> bool {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return false;
    };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if ignored(&name) {
            continue;
        }
        let Ok(md) = e.metadata() else { continue };
        if md.file_attributes() & cf::ATTR_DIRECTORY != 0 {
            if has_local_changes(&e.path()) {
                return true;
            }
            continue;
        }
        match cf::placeholder_info(&e.path()) {
            Ok(Some(ph)) if ph.in_sync => {}
            _ => return true,
        }
    }
    false
}

fn recently_written(md: &std::fs::Metadata) -> bool {
    md.modified()
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .is_some_and(|d| d < SETTLE)
}

impl Engine {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        root: PathBuf,
        client: Option<Arc<Client>>,
        store: Store,
        local: LocalDb,
        work_dir: PathBuf,
        status_path: PathBuf,
        offline_since: Arc<AtomicI64>,
        poll: Duration,
        custom_states: bool,
        shared: Arc<Shared>,
    ) -> Self {
        Self {
            root,
            client,
            store,
            local,
            work_dir,
            status_path,
            offline_since,
            poll,
            custom_states,
            hydrating: shared.hydrating.clone(),
            shared,
            work_counter: 0,
            shown: HashMap::new(),
            warned_names: HashSet::new(),
        }
    }

    fn abs(&self, rel: &str) -> PathBuf {
        if rel.is_empty() {
            return self.root.clone();
        }
        self.root.join(rel.replace('/', "\\"))
    }

    /// Copies a local file into the work dir (content to upload), with its md5.
    fn snapshot(&mut self, path: &Path) -> std::io::Result<(String, String, u64)> {
        self.work_counter += 1;
        let dst = self.work_dir.join(format!(
            "w-{}-{}-{}",
            std::process::id(),
            now(),
            self.work_counter
        ));
        let res = (|| {
            let mut src = std::fs::File::open(path)?;
            let out = std::fs::File::create(&dst)?;
            let mut w = Md5Writer::new(std::io::BufWriter::new(out));
            std::io::copy(&mut src, &mut w)?;
            let n = w.written;
            let (mut out, md5) = w.finish();
            std::io::Write::flush(&mut out)?;
            Ok((md5, n))
        })();
        match res {
            Ok((md5, n)) => Ok((dst.to_string_lossy().into_owned(), md5, n)),
            Err(e) => {
                let _ = std::fs::remove_file(&dst);
                Err(e)
            }
        }
    }

    fn remove_files(paths: impl IntoIterator<Item = String>) {
        for p in paths {
            if !p.is_empty() {
                let _ = std::fs::remove_file(p);
            }
        }
    }

    // ---------------------------------------------------------------- local → store

    /// Compares the disk with the local base and queues the local changes.
    /// Returns (something changed, rescan soon).
    pub fn scan(&mut self) -> Result<(bool, bool)> {
        let mut cx = Scan::default();
        let root = self.root.clone();
        self.walk(&root, "", ROOT_DIR_ID, &mut cx)?;

        for (ino, parent_id, name, rel, abs) in std::mem::take(&mut cx.moves) {
            let over = self
                .local
                .by_rel(&rel)?
                .filter(|d| d.ino != ino && !cx.seen.contains(&d.ino) && !d.is_dir);
            let is_file = self.store.node_by_ino(ino)?.is_some_and(|n| !n.is_dir());
            if let (Some(dst), true) = (over, is_file) {
                // A placeholder renamed over another one ("atomic save" of an already
                // synced temp file): new version of the target, temp trashed on the server.
                match self.snapshot(&abs) {
                    Ok((work, md5, size)) => {
                        let obsolete =
                            self.store
                                .replace_target(ino, dst.ino, Some((&work, &md5, size)))?;
                        Self::remove_files(obsolete);
                        self.local.remove(dst.ino)?;
                        self.local.set_rel(ino, &rel)?;
                        self.local.set_dirty(ino, true)?;
                        tracing::info!(
                            path = rel,
                            "rename over an existing file: new version of the target"
                        );
                    }
                    Err(e) => {
                        tracing::debug!(path = rel, "rename-over source unreadable for now: {e}");
                        cx.retry = true;
                        continue;
                    }
                }
            } else {
                self.store.local_move(ino, &parent_id, &name)?;
                self.local.set_rel(ino, &rel)?;
                self.local.set_dirty(ino, true)?;
                tracing::info!(path = rel, "moved/renamed locally");
            }
            cx.changed = true;
        }
        for (ino, abs) in std::mem::take(&mut cx.modified) {
            cx.changed |= self.local_modified(ino, &abs, &mut cx.retry)?;
        }
        for (ino, abs) in std::mem::take(&mut cx.replaced) {
            cx.changed |= self.local_modified(ino, &abs, &mut cx.retry)?;
            if let Err(e) = cf::convert(&abs, ino, false) {
                tracing::debug!("convert {}: {e:#}", abs.display());
                cx.retry = true;
            }
        }

        // Deletions (with a grace period), handled at the highest missing level.
        let t = now();
        let all = self.local.all()?;
        let missing: Vec<&Item> = all.iter().filter(|i| !cx.seen.contains(&i.ino)).collect();
        let missing_dirs: Vec<&str> = missing
            .iter()
            .filter(|i| i.is_dir)
            .map(|i| i.rel.as_str())
            .collect();
        for it in &all {
            if cx.seen.contains(&it.ino) && it.missing_since.is_some() {
                self.local.set_missing(it.ino, None)?;
            }
        }
        for it in missing {
            if missing_dirs.iter().any(|d| is_under(&it.rel, d)) {
                continue;
            }
            // Reported removed by the watcher: deleted as soon as the notification has settled.
            // Otherwise (a scan that raced an editor's rename sequence...): the grace period.
            let notified = self.shared.removed_ago(&it.rel);
            let due = match (notified, it.missing_since) {
                (Some(ago), _) => ago >= REMOVED_SETTLE,
                (None, Some(s)) => t - s >= DELETE_GRACE_S,
                (None, None) => false,
            };
            if !due {
                if it.missing_since.is_none() {
                    self.local.set_missing(it.ino, Some(t))?;
                }
                cx.retry = true;
                continue;
            }
            if let Some(node) = self.store.node_by_ino(it.ino)?
                && !node.trashed
            {
                let obsolete = self.store.local_trash(it.ino, 0.0, false)?;
                Self::remove_files(obsolete);
                tracing::info!(
                    path = it.rel,
                    notified = notified.is_some(),
                    "deleted locally: moved to the Twake trash"
                );
            }
            self.local.remove_tree(it.ino, &it.rel)?;
            cx.changed = true;
        }
        self.shared.prune_removed();

        // "Always keep on this device" / "Free up space" not (yet) carried out.
        for p in std::mem::take(&mut cx.hydrate) {
            self.spawn_hydration(p);
        }
        for p in std::mem::take(&mut cx.dehydrate) {
            match cf::dehydrate(&p).and_then(|_| cf::set_pin(&p, CF_PIN_STATE_UNSPECIFIED)) {
                Ok(()) => tracing::info!(path = %p.display(), "dehydrated (free up space)"),
                Err(e) => {
                    tracing::debug!("dehydrate {}: {e:#}", p.display());
                    cx.retry = true;
                }
            }
        }
        Ok((cx.changed, cx.retry))
    }

    fn walk(&mut self, dir: &Path, dir_rel: &str, dir_id: &str, cx: &mut Scan) -> Result<()> {
        let rd = match std::fs::read_dir(dir) {
            Ok(rd) => rd,
            Err(e) => {
                tracing::warn!("scan {}: {e}", dir.display());
                cx.retry = true;
                return Ok(());
            }
        };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if ignored(&name) {
                continue;
            }
            let rel = join(dir_rel, &name);
            let abs = entry.path();
            let Ok(md) = entry.metadata() else { continue };
            let attrs = md.file_attributes();
            let is_dir = attrs & cf::ATTR_DIRECTORY != 0;
            let ph = if attrs & cf::ATTR_REPARSE_POINT != 0 {
                match cf::placeholder_info(&abs) {
                    Ok(p) => p,
                    Err(e) => {
                        tracing::debug!("{e:#}");
                        cx.retry = true;
                        continue;
                    }
                }
            } else {
                None
            };
            let mut relabel = false;
            if let Some(ph) = &ph
                && let Some(ino) = ph.ino.filter(|i| !cx.seen.contains(i))
            {
                match self.store.node_by_ino(ino)? {
                    Some(node) if !node.trashed => {
                        cx.seen.insert(ino);
                        let elsewhere_in_db =
                            node.parent_id.as_deref() != Some(dir_id) || node.name != name;
                        let tracked = self.local.get(ino)?;
                        if tracked.is_none() {
                            // Not in the local base: e.g. restored from the Recycle Bin inside
                            // a directory created again locally.
                            self.local.upsert(&Item {
                                ino,
                                rel: rel.clone(),
                                is_dir,
                                md5: if ph.in_sync { node.md5.clone() } else { None },
                                rev: node.rev.clone(),
                                missing_since: None,
                                dirty: !ph.in_sync,
                            })?;
                        }
                        match tracked {
                            Some(it) if it.rel == rel => {}
                            _ if elsewhere_in_db => cx.moves.push((
                                ino,
                                dir_id.to_owned(),
                                name.clone(),
                                rel.clone(),
                                abs.clone(),
                            )),
                            _ => self.local.set_rel(ino, &rel)?,
                        }
                        if is_dir {
                            let id = node.id.clone();
                            self.walk(&abs, &rel, &id, cx)?;
                        } else {
                            if !ph.in_sync {
                                cx.modified.push((ino, abs.clone()));
                            }
                            let not_local =
                                attrs & (cf::ATTR_RECALL_ON_DATA_ACCESS | cf::ATTR_OFFLINE) != 0;
                            if attrs & cf::ATTR_PINNED != 0 && not_local {
                                cx.hydrate.push(abs.clone());
                            }
                            if attrs & cf::ATTR_UNPINNED != 0 && !not_local && ph.in_sync {
                                cx.dehydrate.push(abs.clone());
                            }
                        }
                        continue;
                    }
                    _ => {
                        // Its node is gone or trashed. Still tracked: deleted on the server,
                        // `apply_remote` removes an in-sync copy. Not tracked (restored from the
                        // Recycle Bin after a local deletion) or modified: it becomes a new item.
                        if self.local.get(ino)?.is_some() && (ph.in_sync || is_dir) {
                            continue;
                        }
                        relabel = true;
                    }
                }
            }
            // Not a known placeholder.
            if !is_dir
                && !relabel
                && let Some(it) = self
                    .local
                    .by_rel(&rel)?
                    .filter(|i| !cx.seen.contains(&i.ino) && !i.is_dir)
            {
                cx.seen.insert(it.ino);
                cx.replaced.push((it.ino, abs));
                continue;
            }
            if is_dir {
                let node = self.store.create_local_dir(dir_id, &name)?;
                let r = if relabel {
                    cf::set_identity(&abs, node.ino)
                } else {
                    cf::convert(&abs, node.ino, false)
                };
                if let Err(e) = r {
                    tracing::warn!("convert {}: {e:#}", abs.display());
                }
                self.local.upsert(&Item {
                    ino: node.ino,
                    rel: rel.clone(),
                    is_dir: true,
                    md5: None,
                    rev: String::new(),
                    missing_since: None,
                    dirty: true,
                })?;
                cx.seen.insert(node.ino);
                cx.changed = true;
                tracing::info!(path = rel, "directory created locally");
                let id = node.id.clone();
                self.walk(&abs, &rel, &id, cx)?;
            } else {
                if recently_written(&md) {
                    cx.retry = true;
                    continue;
                }
                let (work, md5, size) = match self.snapshot(&abs) {
                    Ok(s) => s,
                    Err(e) => {
                        tracing::debug!(path = rel, "not readable yet: {e}");
                        cx.retry = true;
                        continue;
                    }
                };
                let node = self.store.create_local_file(dir_id, &name)?;
                self.store.set_local_content(node.ino, size, &md5)?;
                self.store
                    .enqueue_upload(node.ino, None, &work, &md5, size)?;
                self.local.upsert(&Item {
                    ino: node.ino,
                    rel: rel.clone(),
                    is_dir: false,
                    md5: None,
                    rev: String::new(),
                    missing_since: None,
                    dirty: true,
                })?;
                let r = if relabel {
                    cf::set_identity(&abs, node.ino)
                } else {
                    cf::convert(&abs, node.ino, false)
                };
                if let Err(e) = r {
                    // Retried by the next scan ("regular file at a known path").
                    tracing::debug!("convert {}: {e:#}", abs.display());
                    cx.retry = true;
                }
                cx.seen.insert(node.ino);
                cx.changed = true;
                tracing::info!(
                    path = rel,
                    bytes = size,
                    "file created locally: upload queued"
                );
            }
        }
        Ok(())
    }

    /// New local content for `ino` (placeholder not in sync, or file replaced).
    fn local_modified(&mut self, ino: u64, abs: &Path, retry: &mut bool) -> Result<bool> {
        let (Some(node), Some(item)) = (self.store.node_by_ino(ino)?, self.local.get(ino)?) else {
            return Ok(false);
        };
        if self.unplaced_conflict_copy(ino)? {
            // Our version already went into a conflict copy not yet placed on disk: this file
            // becomes that copy at the next cycle, it is not a new version of the original.
            *retry = true;
            return Ok(false);
        }
        if std::fs::metadata(abs).is_ok_and(|m| recently_written(&m)) {
            *retry = true;
            return Ok(false);
        }
        let (work, md5, size) = match self.snapshot(abs) {
            Ok(s) => s,
            Err(e) => {
                tracing::debug!("{} not readable yet: {e}", abs.display());
                *retry = true;
                return Ok(false);
            }
        };
        let pending = self.store.pending_upload(ino)?;
        if pending.as_ref().is_some_and(|op| op.md5 == md5) {
            Self::remove_files([work]);
            return Ok(false);
        }
        // Same content already parked as a conflict: do not queue it again every cycle
        // (conflict copies come with the full engine, lot 5; nothing is lost meanwhile).
        let parked = self
            .store
            .ops(false)?
            .into_iter()
            .any(|o| o.ino == ino && o.state != "pending" && o.md5 == md5);
        if parked {
            Self::remove_files([work]);
            return Ok(false);
        }
        if pending.is_none() && item.md5.as_deref() == Some(md5.as_str()) {
            // Same content as the synced one (metadata change only): back in sync.
            Self::remove_files([work]);
            if let Err(e) = cf::set_in_sync(abs) {
                tracing::debug!("{e:#}");
            }
            return Ok(false);
        }
        let base = if node.id.starts_with(TMP_ID_PREFIX) {
            None
        } else if !item.rev.is_empty() {
            Some(item.rev.clone())
        } else {
            Some(node.rev.clone())
        };
        self.store.set_local_content(ino, size, &md5)?;
        if let Some(old) = self
            .store
            .enqueue_upload(ino, base.as_deref(), &work, &md5, size)?
        {
            Self::remove_files([old]);
        }
        self.local.set_dirty(ino, true)?;
        tracing::info!(
            path = item.rel,
            bytes = size,
            "modified locally: upload queued"
        );
        Ok(true)
    }

    // ---------------------------------------------------------------- store → disk

    /// Is `node` reachable from the root through visible directories?
    fn reachable(&self, node: &Node) -> Result<bool> {
        let mut cur = node.clone();
        for _ in 0..4096 {
            if cur.trashed {
                return Ok(false);
            }
            if cur.id == ROOT_DIR_ID {
                return Ok(true);
            }
            let Some(pid) = cur.parent_id.clone() else {
                return Ok(false);
            };
            match self.store.node_by_id(&pid)? {
                Some(p) => cur = p,
                None => return Ok(false),
            }
        }
        Ok(false)
    }

    /// Makes the disk match the remote tree for everything not changed locally.
    pub fn apply_remote(&mut self) -> Result<bool> {
        let mut changed = false;
        let mut visible = HashSet::new();
        let mut queue = VecDeque::from([(ROOT_DIR_ID.to_owned(), String::new())]);
        while let Some((dir_id, dir_rel)) = queue.pop_front() {
            // New remote items of this folder: created on disk in one call at the end of the
            // folder (see `cf::create_placeholders`); names already on disk read once.
            let mut to_create: Vec<(Node, String)> = Vec::new();
            let mut on_disk: Option<HashSet<String>> = None;
            for node in self.store.children(&dir_id)? {
                if !valid_windows_name(&node.name) {
                    if self.warned_names.insert(node.ino) {
                        tracing::warn!(
                            name = node.name,
                            "name not allowed on Windows: kept online only"
                        );
                    }
                    continue;
                }
                let rel = join(&dir_rel, &node.name);
                visible.insert(node.ino);
                let mut placed = Some(rel.clone());
                match self.local.get(node.ino)? {
                    None if node.is_tmp() => {
                        // Created on this device (e.g. a conflict copy not placed yet): its
                        // content is local, there is nothing to fetch from the server.
                        placed = None;
                    }
                    None => {
                        let names = on_disk.get_or_insert_with(|| {
                            std::fs::read_dir(self.abs(&dir_rel))
                                .map(|rd| {
                                    rd.filter_map(|e| e.ok())
                                        .map(|e| e.file_name().to_string_lossy().to_lowercase())
                                        .collect()
                                })
                                .unwrap_or_default()
                        });
                        if names.contains(&node.name.to_lowercase()) {
                            // A local item with this name the scan has not registered yet,
                            // or a case clash: leave it, the next cycles sort it out.
                            tracing::debug!(path = rel, "remote item: local name already taken");
                            placed = None;
                        } else {
                            // Created below with the other new items of the folder; its
                            // sub-folder is walked after (breadth first).
                            to_create.push((node.clone(), rel.clone()));
                        }
                    }
                    Some(it) => {
                        if it.rel != rel {
                            let (from, to) = (self.abs(&it.rel), self.abs(&rel));
                            if std::fs::symlink_metadata(&to).is_ok() {
                                tracing::warn!(
                                    from = it.rel,
                                    to = rel,
                                    "remote move: destination name taken locally"
                                );
                                placed = Some(it.rel.clone());
                            } else {
                                match std::fs::rename(&from, &to) {
                                    Ok(()) => {
                                        self.local.move_prefix(&it.rel, &rel)?;
                                        changed = true;
                                        tracing::info!(
                                            from = it.rel,
                                            to = rel,
                                            "moved/renamed on the server"
                                        );
                                    }
                                    Err(e) => {
                                        tracing::warn!(
                                            from = it.rel,
                                            to = rel,
                                            "remote move failed: {e}"
                                        );
                                        placed = Some(it.rel.clone());
                                    }
                                }
                            }
                        }
                        let at = placed.clone().unwrap_or(it.rel.clone());
                        if !node.is_dir()
                            && node.md5 != it.md5
                            && !it.dirty
                            && self.store.pending_upload(node.ino)?.is_none()
                        {
                            changed |= self.remote_content_changed(&node, &at)?;
                        } else if node.rev != it.rev && !it.dirty {
                            self.local
                                .set_synced(node.ino, it.md5.as_deref(), &node.rev)?;
                        }
                    }
                }
                if node.is_dir()
                    && let Some(r) = placed
                {
                    queue.push_back((node.id.clone(), r));
                }
            }
            if !to_create.is_empty() {
                let nodes: Vec<&Node> = to_create.iter().map(|(n, _)| n).collect();
                let results = match cf::create_placeholders(&self.abs(&dir_rel), &nodes) {
                    Ok(r) => r,
                    Err(e) => {
                        tracing::warn!("{e:#}");
                        nodes
                            .iter()
                            .map(|_| Err(anyhow::anyhow!("not created")))
                            .collect()
                    }
                };
                for ((node, rel), res) in to_create.iter().zip(results) {
                    match res {
                        Ok(()) => {
                            self.local.upsert(&Item {
                                ino: node.ino,
                                rel: rel.clone(),
                                is_dir: node.is_dir(),
                                md5: node.md5.clone(),
                                rev: node.rev.clone(),
                                missing_since: None,
                                dirty: false,
                            })?;
                            changed = true;
                            tracing::debug!(path = rel, "placeholder created");
                        }
                        Err(e) => {
                            tracing::warn!("{e:#}");
                            // Not on disk: its contents are not walked this time.
                            queue.retain(|(id, _)| id != &node.id);
                        }
                    }
                }
            }
        }
        // Remote deletions: items whose node is gone, trashed or unreachable.
        for it in self.local.all()? {
            if visible.contains(&it.ino) {
                continue;
            }
            let gone = match self.store.node_by_ino(it.ino)? {
                None => true,
                Some(n) => !self.reachable(&n)?,
            };
            if !gone {
                continue;
            }
            let abs = self.abs(&it.rel);
            if std::fs::symlink_metadata(&abs).is_ok() {
                if it.is_dir {
                    if has_local_changes(&abs) {
                        tracing::warn!(
                            path = it.rel,
                            "deleted on the server but holds local changes: kept"
                        );
                    } else if let Err(e) = remove_tree(&abs) {
                        tracing::warn!(path = it.rel, "removing: {e}");
                        continue;
                    }
                } else {
                    match cf::placeholder_info(&abs) {
                        Ok(Some(ph)) if ph.in_sync => {
                            if let Err(e) = std::fs::remove_file(&abs) {
                                tracing::warn!(path = it.rel, "removing: {e}");
                                continue;
                            }
                        }
                        _ => tracing::warn!(
                            path = it.rel,
                            "deleted on the server but modified locally: kept"
                        ),
                    }
                }
            }
            self.local.remove_tree(it.ino, &it.rel)?;
            changed = true;
            tracing::info!(path = it.rel, "deleted on the server: removed locally");
        }
        Ok(changed)
    }

    fn remote_content_changed(&mut self, node: &Node, rel: &str) -> Result<bool> {
        let abs = self.abs(rel);
        let ph = match cf::placeholder_info(&abs) {
            Ok(Some(ph)) => ph,
            _ => return Ok(false),
        };
        if !ph.in_sync {
            return Ok(false); // local change pending: its upload will meet the conflict
        }
        let attrs = std::fs::symlink_metadata(&abs)
            .map(|m| m.file_attributes())
            .unwrap_or(0);
        let hydrated = attrs & (cf::ATTR_RECALL_ON_DATA_ACCESS | cf::ATTR_OFFLINE) == 0;
        match cf::update(&abs, node, hydrated) {
            Ok(()) => {
                self.local
                    .set_synced(node.ino, node.md5.as_deref(), &node.rev)?;
                tracing::info!(
                    path = rel,
                    "content changed on the server: placeholder updated"
                );
                // Pinned, or a document edited recently in the office editor whose content was
                // on this device ("keep fresh"): the new version is downloaded at once.
                let fresh = self.store.keep_fresh_until(&node.id)?.is_some();
                if attrs & cf::ATTR_PINNED != 0 || (fresh && hydrated) {
                    self.spawn_hydration(abs);
                }
                Ok(true)
            }
            Err(e) => {
                tracing::warn!("{e:#} (file in use? retried later)");
                Ok(false)
            }
        }
    }

    fn spawn_hydration(&self, path: PathBuf) {
        if !self.hydrating.lock().unwrap().insert(path.clone()) {
            return;
        }
        let set = self.hydrating.clone();
        std::thread::spawn(move || {
            match cf::hydrate(&path) {
                Ok(()) => {
                    tracing::info!(path = %path.display(), "hydrated (always keep on this device)")
                }
                Err(e) => tracing::warn!("{e:#}"),
            }
            set.lock().unwrap().remove(&path);
        });
    }

    // ---------------------------------------------------------------- confirmation

    /// Local changes confirmed by the server: placeholders back in sync, custom states.
    pub fn finalize(&mut self) -> Result<()> {
        let ops = self.store.ops(false)?;
        let pending: HashSet<u64> = ops
            .iter()
            .filter(|o| o.state == "pending")
            .map(|o| o.ino)
            .collect();
        let parked: HashSet<u64> = ops
            .iter()
            .filter(|o| o.state != "pending")
            .map(|o| o.ino)
            .collect();
        let mut wanted: HashMap<u64, (&'static str, String)> = HashMap::new();
        for it in self.local.dirty()? {
            if parked.contains(&it.ino) {
                wanted.insert(it.ino, ("conflict", it.rel.clone()));
                continue;
            }
            if pending.contains(&it.ino) {
                wanted.insert(it.ino, ("pending", it.rel.clone()));
                continue;
            }
            let Some(node) = self.store.node_by_ino(it.ino)? else {
                continue;
            };
            if node.id.starts_with(TMP_ID_PREFIX) {
                continue;
            }
            let abs = self.abs(&it.rel);
            if !it.is_dir {
                match file_md5(&abs) {
                    Ok((md5, _)) if Some(&md5) == node.md5.as_ref() => {}
                    _ => continue, // changed again since: next scan
                }
            }
            match cf::set_in_sync(&abs) {
                Ok(()) => {
                    self.local
                        .set_synced(it.ino, node.md5.as_deref(), &node.rev)?;
                    tracing::info!(path = it.rel, "local change confirmed: in sync");
                }
                Err(e) => tracing::debug!("{e:#}"),
            }
        }
        if self.custom_states {
            self.update_custom_states(wanted);
        }
        Ok(())
    }

    fn update_custom_states(&mut self, wanted: HashMap<u64, (&'static str, String)>) {
        let stale: Vec<u64> = self
            .shown
            .keys()
            .filter(|k| !wanted.contains_key(k))
            .copied()
            .collect();
        for ino in stale {
            self.shown.remove(&ino);
            if let Ok(Some(it)) = self.local.get(ino) {
                let p = self.abs(&it.rel);
                if let Err(e) = cf::set_custom_state(&p, None) {
                    tracing::debug!("clear custom state: {e:#}");
                }
                cf::shell_refresh(&p);
            }
        }
        for (ino, (state, rel)) in wanted {
            if self.shown.get(&ino) == Some(&state) {
                continue;
            }
            let p = self.abs(&rel);
            let (label, icon) = match state {
                "conflict" => ("Conflit", "%SystemRoot%\\System32\\imageres.dll,-1403"),
                _ => (
                    "En attente d'envoi",
                    "%SystemRoot%\\System32\\imageres.dll,-1401",
                ),
            };
            match cf::set_custom_state(&p, Some((label, icon))) {
                Ok(()) => {
                    self.shown.insert(ino, state);
                    cf::shell_refresh(&p);
                    tracing::info!(path = rel, state, "custom state set");
                }
                Err(e) => {
                    tracing::warn!("custom state ({state}) on {rel}: {e:#}");
                    self.shown.insert(ino, state); // do not retry every cycle
                }
            }
        }
    }

    // ---------------------------------------------------------------- loop

    fn remote_cycle(&mut self) -> twake_core::Result<(u64, u64)> {
        let Some(client) = self.client.clone() else {
            return Ok((0, 0));
        };
        let (mut pulled, mut pushed) = (0, 0);
        for round in 0..6 {
            // Edit locks of the office editor: hold back server changes to the files open in
            // the local editor; apply those held for files unlocked or edited since.
            self.store
                .set_edit_locked(self.shared.edit_locks.locked().0);
            let (released, obsolete) = self.store.release_held()?;
            pulled += released.upserts + released.deletes;
            Self::remove_files(obsolete);
            let st = sync::pull(&client, &mut self.store, 2000)?;
            pulled += st.changes;
            // Changed on both sides: the planner decides (conflict copy of the local version,
            // server name wins, restore…), as in twake-sync.
            // (Network reachable here: the public name is looked up once, then kept.)
            let who = self.who(&client);
            let (plan, obsolete) = self.store.plan(&who)?;
            if plan.changed() {
                tracing::info!(?plan, "planner");
            }
            for p in obsolete {
                if !self.store.path_referenced(&p)? {
                    let _ = std::fs::remove_file(p);
                }
            }
            if let Err(e) = self.place_conflict_copies() {
                tracing::error!("conflict copies: {e:#}");
            }
            if let Err(e) = self.apply_remote() {
                tracing::error!("apply remote changes: {e:#}");
            }
            let r = ops::run_pending(&client, &mut self.store, &ops::Ctx::default())?;
            pushed += r.done;
            if r.done == 0 && r.replan == 0 {
                break;
            }
            if round == 5 {
                tracing::warn!("still changing after 6 rounds, continuing at the next cycle");
            }
        }
        let _ = self.store.clear_keep_fresh(false);
        Ok((pulled, pushed))
    }

    /// Public name of the account, used in the names of conflict copies.
    fn who(&self, client: &Client) -> String {
        if let Ok(Some(n)) = self.store.meta_get("public_name") {
            return n;
        }
        match client.public_name() {
            Ok(Some(n)) => {
                let _ = self.store.meta_set("public_name", &n);
                n
            }
            _ => "Twake Desktop".into(),
        }
    }

    /// Does `ino` (an original) have a conflict copy made by the planner but not yet placed
    /// on disk?
    fn unplaced_conflict_copy(&self, ino: u64) -> Result<bool> {
        for c in self.store.conflicts(true)? {
            if c.kind == "content"
                && c.orig_ino == ino
                && c.copy_ino != ino
                && self.local.get(c.copy_ino)?.is_none()
                && self
                    .store
                    .node_by_ino(c.copy_ino)?
                    .is_some_and(|n| n.is_tmp() && !n.trashed)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Content conflicts made by the planner (`make_conflict_copy`): the local version became
    /// a new item, the conflict copy "Nom (conflit <qui> <date locale>).ext", uploaded as a
    /// new file; the original keeps the server version. On disk, the file holding our version
    /// is relabelled with the copy's identity and renamed to the copy's name (an editor that
    /// keeps working on our version finds it there); `apply_remote` then puts a placeholder of
    /// the server version back under the original name. True if something was placed.
    pub fn place_conflict_copies(&mut self) -> Result<bool> {
        let mut changed = false;
        for c in self.store.conflicts(true)? {
            if c.kind != "content" || c.orig_ino == c.copy_ino {
                continue;
            }
            if self.local.get(c.copy_ino)?.is_some() {
                continue;
            }
            let Some(copy) = self.store.node_by_ino(c.copy_ino)? else {
                continue;
            };
            if !copy.is_tmp() || copy.trashed {
                continue;
            }
            let Some(orig) = self.local.get(c.orig_ino)? else {
                continue;
            };
            let dir_rel = orig.rel.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
            let copy_rel = join(dir_rel, &copy.name);
            let (from, to) = (self.abs(&orig.rel), self.abs(&copy_rel));
            if std::fs::symlink_metadata(&to).is_ok() {
                tracing::warn!(
                    path = copy_rel,
                    "conflict copy: name taken on disk, retried later"
                );
                continue;
            }
            let attrs = std::fs::symlink_metadata(&from)
                .map(|m| m.file_attributes())
                .ok();
            let ph = if attrs.is_some_and(|a| a & cf::ATTR_REPARSE_POINT != 0) {
                cf::placeholder_info(&from).ok().flatten()
            } else {
                None
            };
            let ours_on_disk = match (&ph, attrs) {
                // Placeholder of the original, modified locally: it holds our version.
                (Some(ph), _) => ph.ino == Some(c.orig_ino) && !ph.in_sync,
                // Regular file (atomic save not converted yet): our version too.
                (None, Some(a)) => a & cf::ATTR_DIRECTORY == 0,
                (None, None) => false,
            };
            if ours_on_disk {
                // Relabel first, then rename: a failure leaves the file as it was.
                if ph.is_some()
                    && let Err(e) = cf::set_identity(&from, copy.ino)
                {
                    tracing::debug!(
                        path = orig.rel,
                        "conflict copy: relabel failed (in use?): {e:#}"
                    );
                    continue;
                }
                if let Err(e) = std::fs::rename(&from, &to) {
                    tracing::debug!(
                        path = orig.rel,
                        "conflict copy: rename failed (in use?): {e}"
                    );
                    if ph.is_some() {
                        let _ = cf::set_identity(&from, c.orig_ino);
                    }
                    continue;
                }
                if ph.is_none()
                    && let Err(e) = cf::convert(&to, copy.ino, false)
                {
                    tracing::debug!("convert {}: {e:#}", to.display());
                }
                // The original comes back as a placeholder of the server version.
                self.local.remove(c.orig_ino)?;
            } else {
                // Our version is only in the upload's snapshot (the file changed since, or is
                // gone): the copy is written from it.
                let Some(up) = self.store.pending_upload(c.copy_ino)? else {
                    continue;
                };
                if let Err(e) = std::fs::copy(&up.path, &to) {
                    tracing::warn!(path = copy_rel, "conflict copy: {e}");
                    continue;
                }
                if let Err(e) = cf::convert(&to, copy.ino, false) {
                    tracing::debug!("convert {}: {e:#}", to.display());
                }
            }
            self.local.upsert(&Item {
                ino: copy.ino,
                rel: copy_rel.clone(),
                is_dir: false,
                md5: None,
                rev: String::new(),
                missing_since: None,
                dirty: true,
            })?;
            cf::shell_refresh(&to);
            tracing::warn!(
                path = orig.rel,
                copy = copy_rel,
                "content conflict: local version placed in the conflict copy, original = server version"
            );
            changed = true;
        }
        Ok(changed)
    }

    /// UI figures after a cycle that reached the server: last sync, tree size (when something
    /// changed), quota (every 60 s; needs the `io.cozy.settings` scope).
    fn after_successful_cycle(&self, changed: bool, last_quota: &mut Option<Instant>) {
        self.shared
            .set_figure("offline_since", serde_json::Value::Null);
        self.shared
            .set_figure("last_sync_at", serde_json::json!(twake_core::util::now_s()));
        if changed && let Ok(t) = self.store.tree_stats() {
            self.shared
                .set_figure("items", serde_json::json!(t.visible_files + t.visible_dirs));
        }
        if last_quota.is_none_or(|t| t.elapsed() > Duration::from_secs(60))
            && let Some(c) = &self.client
        {
            *last_quota = Some(Instant::now());
            match c.disk_usage() {
                Ok((used, total)) => self.shared.set_figure(
                    "quota",
                    serde_json::json!({"used_bytes": used, "total_bytes": total}),
                ),
                Err(e) => tracing::debug!("quota not available: {e}"),
            }
        }
    }

    fn write_status(&self, state: &str, extra: serde_json::Value) {
        let mut v = serde_json::json!({
            "state": state,
            "pending_ops": self.store.pending_ops().unwrap_or(0),
            "dirty_items": self.local.dirty().map(|d| d.len()).unwrap_or(0),
            "parked_ops": self.store.ops(false).map(|o| o.iter().filter(|o| o.state != "pending").count()).unwrap_or(0),
            "at": SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0),
        });
        if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        let tmp = self.status_path.with_extension("json.tmp");
        if std::fs::write(&tmp, v.to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, &self.status_path);
        }
        // The app's contract says "syncing" where status.json (tests/windows) says "pending".
        if v["state"] == "pending" {
            v["state"] = serde_json::json!("syncing");
        }
        *self.shared.status.lock().unwrap() = v;
    }

    pub fn run(mut self, rx: Receiver<Wake>) {
        let t0 = Instant::now();
        let mut offline = false;
        let mut realtime_up = false;
        let mut first = true;
        let mut last_quota: Option<Instant> = None;
        loop {
            let t = Instant::now();
            let started_at = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs_f64())
                .unwrap_or(0.0);
            let mut retry = false;
            let scan_no = self.shared.scan_started();
            match self.scan() {
                Ok((_, r)) => retry = r,
                Err(e) => tracing::error!("local scan: {e:#}"),
            }
            self.shared.scan_finished(scan_no);
            // Paused: local changes are still queued, nothing goes to or comes from the server.
            let paused = self.shared.paused.load(Ordering::Relaxed);
            let net = if paused {
                Ok((0, 0))
            } else {
                self.remote_cycle()
            };
            if paused || self.client.is_none() || net.is_err() {
                // Offline (or no credentials): still reflect what the store knows.
                if let Err(e) = self.apply_remote() {
                    tracing::error!("apply remote changes: {e:#}");
                }
            }
            let mut error = serde_json::json!({});
            let (state, pulled, pushed) = match net {
                Ok(_) if paused => ("paused", 0, 0),
                Ok((pulled, pushed)) => {
                    self.offline_since.store(0, Ordering::Relaxed);
                    if offline {
                        tracing::info!("back online");
                        let _ = self.store.log_activity("online", serde_json::json!({}));
                        offline = false;
                    }
                    self.after_successful_cycle(first || pulled + pushed > 0, &mut last_quota);
                    first = false;
                    ("syncing", pulled, pushed)
                }
                Err(e) if e.is_network() => {
                    if !offline {
                        tracing::warn!("offline, local changes stay queued: {e}");
                        let _ = self
                            .store
                            .log_activity("offline", serde_json::json!({"error": e.to_string()}));
                        self.shared.set_figure(
                            "offline_since",
                            serde_json::json!(twake_core::util::now_s()),
                        );
                        offline = true;
                    }
                    if self.offline_since.load(Ordering::Relaxed) == 0 {
                        self.offline_since.store(now(), Ordering::Relaxed);
                    }
                    ("offline", 0, 0)
                }
                Err(e) => {
                    tracing::error!("sync cycle failed: {e}");
                    // auth_expired: the app shows "reconnect your account".
                    let kind = if e.is_auth() {
                        "auth_expired"
                    } else {
                        "service"
                    };
                    error = serde_json::json!({"error": e.to_string(), "error_kind": kind});
                    ("error", 0, 0)
                }
            };
            if let Err(e) = self.finalize() {
                tracing::error!("finalize: {e:#}");
            }
            let pending = self.store.pending_ops().unwrap_or(0);
            let state = match state {
                "syncing" if pending == 0 && !retry => "up_to_date",
                "syncing" => "pending",
                s => s,
            };
            if pulled + pushed > 0 {
                tracing::info!(
                    pulled,
                    pushed,
                    pending,
                    ms = t.elapsed().as_millis() as u64,
                    "cycle"
                );
            }
            let mut extra = serde_json::json!({"since_start_s": t0.elapsed().as_secs_f64(), "started_at": started_at,
                    "last_cycle_s": t.elapsed().as_secs_f64(), "pulled": pulled, "pushed": pushed,
                    "realtime": realtime_up, "hydrating": self.hydrating.lock().unwrap().len()});
            if let (Some(o), Some(e)) = (extra.as_object_mut(), error.as_object()) {
                o.extend(e.clone());
            }
            self.write_status(state, extra);
            let wait = if paused {
                Duration::from_secs(3600)
            } else if retry {
                Duration::from_secs(1)
            } else if offline {
                Duration::from_secs(5)
            } else if state != "up_to_date" {
                Duration::from_secs(2)
            } else if self.poll.is_zero() {
                Duration::from_secs(24 * 3600)
            } else {
                self.poll
            };
            // Edit lock leases: wake up when one expires (apply what it held back).
            let wait = match self.shared.edit_locks.locked().1 {
                Some(left) => wait.min(left + Duration::from_millis(50)),
                None => wait,
            };
            let wake = match rx.recv_timeout(wait) {
                Ok(w) => Some(w),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            };
            let delay = match wake {
                Some(Wake::Local) => Duration::from_millis(500),
                Some(Wake::Realtime(_)) => Duration::from_millis(100),
                Some(Wake::Api) | None => Duration::ZERO,
            };
            let mut track = |w: &Wake| {
                if let Wake::Realtime(sig) = w {
                    realtime_up = *sig != twake_core::realtime::Signal::Disconnected;
                }
            };
            if let Some(w) = &wake {
                track(w);
            }
            std::thread::sleep(delay);
            while let Ok(w) = rx.try_recv() {
                track(&w);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert!(valid_windows_name("Plan (conflit Claire 2026-12-15).docx"));
        assert!(!valid_windows_name("a:b interdit sous Windows.txt"));
        assert!(!valid_windows_name("CON.txt"));
        assert!(!valid_windows_name("COM1"));
        assert!(valid_windows_name("COM10"));
        assert!(!valid_windows_name("fin."));
        assert!(ignored("~$Plan.docx") && ignored("~WRL0001.tmp") && ignored("desktop.ini"));
        assert!(!ignored("Plan.docx"));
        assert_eq!(join("", "a"), "a");
        assert_eq!(join("Projets", "a"), "Projets/a");
        assert!(is_under("Projets/a", "Projets") && !is_under("Projets2/a", "Projets"));
    }

    #[test]
    fn removed_hints() {
        let s = Shared::new(
            PathBuf::new(),
            PathBuf::new(),
            PathBuf::new(),
            Arc::new(AtomicI64::new(0)),
        );
        assert!(s.removed_ago("Projets/a.txt").is_none());
        s.note_removed(["Projets\\Vieux".to_string()]);
        assert!(s.removed_ago("Projets/Vieux").is_some());
        assert!(s.removed_ago("projets/vieux/a.txt").is_some()); // below it, case-insensitive
        assert!(s.removed_ago("Projets/Vieux2").is_none());
        assert!(s.removed_ago("Projets").is_none());
    }
}
