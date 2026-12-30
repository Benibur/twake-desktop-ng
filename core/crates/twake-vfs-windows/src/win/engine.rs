//! Sync engine of the Windows adapter: one thread, one cycle at a time.
//!
//! Cycle: **scan** (disk vs local base → store ops), **pull** (changes feed → store),
//! **apply** (store vs local base → placeholders created/moved/updated/removed),
//! **push** (ops → server), again pull + apply while something was pushed (our echoes),
//! then **finalize** (confirmed local changes → placeholders marked in sync).
//!
//! Local changes do not go through the provider (they are plain NTFS operations): they are
//! found by comparing the disk with the local base (`vfs.db`), **only where the system says
//! something changed** (P52, 2026-12-22): the watcher (`ReadDirectoryChangesW`) gives the
//! changed paths, and a scan looks at those entries only ([`Engine::scan_paths`]; a folder
//! that appears or moves is walked with its content). The whole tree is walked only at startup,
//! after lost notifications (buffer overflow) and, as a safety net, every
//! [`FULL_SCAN_EVERY`] ([`Engine::scan_full`]). A walk lists each folder in one call with the
//! NTFS file ids and times of its entries ([`cf::list_dir`]) and opens an entry (to read its
//! placeholder identity and in-sync state) only when its fingerprint differs from the one
//! recorded when it was last seen in sync (`Item::stamp`). A wake-up by the server alone does
//! not scan the disk; the engine's own writes (placeholders created, renamed, updated) record
//! their fingerprint, so their notifications cost a look at those entries only.
//!
//! What a look at an entry finds:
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
//!   Before trashing an item whose NTFS file id is known, the engine looks the id up: still in
//!   the sync root under another name, it was moved (notification lost), not deleted.
//!
//! Remote changes are applied incrementally too ([`Engine::apply_remote`]): only the nodes of
//! `twake.db` written since the last application (`local_seq` > `applied_seq`, kept in
//! `vfs.db`), plus the rows deleted by the feed; a folder that appears is filled breadth first.
//! The whole remote tree is compared with the disk on the first run, after a resync or a
//! conflict resolution by the app, after a large batch, and with the periodic full scan.
//!
//! After each pull the planner of `twake-core` runs (same rules as `twake-sync`): a content
//! conflict makes a conflict copy of the local version, which is then placed on disk
//! ([`Engine::place_conflict_copies`]). Office editor integration (ADR 016, as in
//! `twake-sync`): **edit locks** (`edit.begin` / `edit.end`) hold back server changes to a file
//! open in the local editor; **keep fresh** marks (`cache.keep_fresh`) hydrate at once the new
//! server versions of recently edited documents.

use super::cf;
use super::drives;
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
use twake_core::discover::{discover_shares, refresh_links, share_of};
use twake_core::editlock::{EditLock, EditLocks};
use twake_core::store::{Node, Store, TMP_ID_PREFIX};
use twake_core::util::Md5Writer;
use twake_core::{ROOT_DIR_ID, SHARED_DRIVES_DIR_ID, drive_feed, drive_of, ops, sync};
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
/// The remote cycle waits at most this long for local files being written (EDGE-DL-02: a file
/// edited while the server trashes its folder is recorded as a local change first, as `twake-sync`
/// records it at once, so that the planner restores the folder instead of the file becoming a
/// new item).
const SETTLE_WAIT_MAX: Duration = Duration::from_secs(5);
/// Cycles that may leave nodes to apply again before the state says "up to date" anyway.
const REVISIT_ROUNDS: u32 = 10;
/// Safety net: the whole sync root is walked again this often (besides startup and lost
/// notifications). Cheap (folder listings, no file opened for unchanged entries), but rare.
const FULL_SCAN_EVERY: Duration = Duration::from_secs(30 * 60);
/// More notified names than this in one folder: the folder is listed once (file ids and
/// fingerprints of all its entries) instead of looking at each name.
const LIST_ABOVE: usize = 4;
/// More changed nodes than this since the last application: the whole remote tree is
/// compared (placeholders of a folder created in one call), not node by node.
const INCREMENTAL_MAX: usize = 3000;
/// The sharings (shared drives, folders, rights) are read again this often, besides startup,
/// the return of the network, a realtime event on `io.cozy.sharings` and a refused write.
const SHARES_EVERY: Duration = Duration::from_secs(60);

/// Local work for the engine's next scan: notified paths (watcher, RPC) and paths to look at
/// again (file being written, deletion grace period…).
#[derive(Default)]
pub struct Dirty {
    /// Lowercase relative path (`/`-separated) → (path as given, deep = walk its whole subtree).
    pub paths: HashMap<String, (String, bool)>,
    /// Walk the whole tree (startup, lost notifications).
    pub full: bool,
}

impl Dirty {
    pub fn add(&mut self, rel: &str, deep: bool) {
        let e = self
            .paths
            .entry(rel.to_lowercase())
            .or_insert_with(|| (rel.to_owned(), false));
        e.1 |= deep;
    }

    pub fn merge(&mut self, other: Dirty) {
        self.full |= other.full;
        for (_, (p, d)) in other.paths {
            self.add(&p, d);
        }
    }

    pub fn is_empty(&self) -> bool {
        !self.full && self.paths.is_empty()
    }

    /// `from` (and what is below it) was moved to `to` by the engine: paths waiting for a scan
    /// follow it (a file left for the next scan in a folder moved by the server, EDGE-MV-03).
    pub fn move_prefix(&mut self, from: &str, to: &str) {
        let low = from.to_lowercase();
        let moved: Vec<String> = self
            .paths
            .keys()
            .filter(|k| **k == low || k.starts_with(&format!("{low}/")))
            .cloned()
            .collect();
        for k in moved {
            if let Some((p, deep)) = self.paths.remove(&k) {
                self.add(&format!("{to}{}", &p[from.len().min(p.len())..]), deep);
            }
        }
    }
}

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
    /// Local full-text index (ADR 028), once started.
    pub index: std::sync::OnceLock<twake_index::indexer::Handle>,
    tx: Mutex<Option<Sender<Wake>>>,
    /// Local scans (started, finished): lets an RPC wait for a scan that started after it
    /// ([`Shared::wait_fresh_scan`]).
    scans: Mutex<(u64, u64)>,
    scans_cv: Condvar,
    /// Paths (relative, `/`-separated, lowercase) reported removed by the watcher, and when.
    removed: Mutex<HashMap<String, Instant>>,
    /// Paths to look at in the next scan (watcher, RPC).
    dirty: Mutex<Dirty>,
    /// Compare the whole remote tree with the disk at the next application (conflict
    /// resolved or resync by the app: rows written by another connection).
    full_apply: AtomicBool,
    /// `ops.revert` done by the RPC server: (items whose local version is dropped, to place again
    /// as the server's; rows removed by the revert).
    reverted: Mutex<(Vec<u64>, Vec<u64>)>,
    /// Hydrated files and their last use (content cache, `cache.rs`).
    pub hydrated: Arc<super::cache::Hydrated>,
    /// Run the eviction pass at the next cycle (settings changed).
    evict_now: AtomicBool,
}

impl Shared {
    pub fn new(
        root: PathBuf,
        db_path: PathBuf,
        local_path: PathBuf,
        offline_since: Arc<AtomicI64>,
        hydrated: Arc<super::cache::Hydrated>,
    ) -> Self {
        Self {
            hydrated,
            evict_now: AtomicBool::new(false),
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
            index: std::sync::OnceLock::new(),
            tx: Mutex::new(None),
            scans: Mutex::new((0, 0)),
            scans_cv: Condvar::new(),
            removed: Mutex::new(HashMap::new()),
            dirty: Mutex::new(Dirty::default()),
            full_apply: AtomicBool::new(false),
            reverted: Mutex::new((Vec::new(), Vec::new())),
        }
    }

    /// A batch of the watcher (empty: notifications were lost). Returns whether the engine
    /// has something to look at (changes of ignored names alone do not wake it).
    pub fn note_changes(&self, changes: &[super::watcher::Change]) -> bool {
        if changes.is_empty() {
            self.dirty.lock().unwrap().full = true;
            return true;
        }
        let mut removed = Vec::new();
        let mut relevant = false;
        {
            let mut d = self.dirty.lock().unwrap();
            for c in changes {
                let rel = c.path.replace('\\', "/");
                if c.removed {
                    removed.push(rel.clone());
                }
                if ignored(rel.rsplit('/').next().unwrap_or(&rel)) {
                    continue;
                }
                relevant = true;
                d.add(&rel, false);
            }
        }
        self.note_removed(removed);
        relevant
    }

    /// Asks the next scan to look at `rel` (and, if `deep`, at everything below it).
    pub fn mark_dirty(&self, rel: &str, deep: bool) {
        self.dirty.lock().unwrap().add(rel, deep);
    }

    fn take_dirty(&self) -> Dirty {
        std::mem::take(&mut *self.dirty.lock().unwrap())
    }

    /// The next application of remote changes compares the whole remote tree with the disk.
    /// After `ops.revert` (twake-core's `revert_op`, run by the RPC server): `reset` = items
    /// whose local version is dropped (its content went to « Récupérés »): the engine removes
    /// them from disk and places the server version again; `gone` = rows the revert removed.
    pub fn note_reverted(&self, reset: &[u64], gone: &[u64]) {
        let mut r = self.reverted.lock().unwrap();
        r.0.extend_from_slice(reset);
        r.1.extend_from_slice(gone);
        drop(r);
        self.wake(Wake::Api);
    }

    /// The engine runs its cache eviction pass at once (settings changed).
    pub fn request_eviction(&self) {
        self.evict_now.store(true, Ordering::Relaxed);
        self.wake(Wake::Api);
    }

    pub fn request_full_apply(&self) {
        self.full_apply.store(true, Ordering::Relaxed);
    }

    /// Path relative to the sync root (`/`-separated) of an absolute path inside it.
    pub fn rel_of(&self, abs: &Path) -> Option<String> {
        rel_under(&self.root, abs)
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
    /// Paths to look at again at the next scan (left by the previous one).
    retry_paths: Dirty,
    /// End of the last full scan (None: not done yet since startup).
    last_full: Option<Instant>,
    /// `local_seq` of twake.db up to which the remote tree is applied on disk (0: never).
    applied_seq: i64,
    /// Compare the whole remote tree at the next application.
    full_apply: bool,
    /// Nodes to apply again (creation, move or update that failed, original of a conflict
    /// copy…): an incremental application only sees nodes written since the last one.
    revisit: HashSet<u64>,
    /// Consecutive cycles that left each node to apply again (`revisit`): tried again shortly,
    /// the state not "up to date", a few times per node (a lasting clash waits).
    revisit_rounds: HashMap<u64, u32>,
    /// The last scan left files being written (less than [`SETTLE`] old) or deletions reported
    /// by the watcher (less than [`REMOVED_SETTLE`] old) for the next one.
    settling: bool,
    /// Since when the remote cycle waits for such files (bounded, [`SETTLE_WAIT_MAX`]).
    settling_since: Option<Instant>,
    /// Folders of « Récupérés » placed by `place_recovered`, filled breadth first after.
    new_local_dirs: Vec<(String, String)>,
    /// Last scan, for status.json: (kind, entries looked at, ms).
    last_scan: (&'static str, u64, u64),
    /// The "items" figure: when it was last counted, and whether the tree changed since.
    last_items: Option<Instant>,
    items_stale: bool,
    /// Shared drives that cannot be read right now (named in the status, retried).
    drives_down: drives::DrivesDown,
    /// Last discovery of the sharings (None: not done since startup or since offline).
    last_shares: Option<Instant>,
    /// A sharing changed (realtime event): read them again at the next cycle.
    sharings_changed: bool,
    /// Retry delay (s) asked by a drive that could not be read in the last cycle.
    drive_retry: Option<f64>,
    /// Shortcuts placed in « Drives partagés » (file name → target folder, absolute).
    links: HashMap<String, PathBuf>,
    /// Local paths whose change was refused (« Drives partagés »): warned once.
    refused_paths: HashSet<String>,
    /// Rights of the sharings as last applied on disk (read-only attribute).
    rights: Vec<(String, bool)>,
    /// Last eviction pass of the content cache.
    last_evict: Option<Instant>,
}

#[derive(Default)]
struct Scan {
    seen: HashSet<u64>,
    /// Paths (lowercase) already looked at in this scan.
    visited: HashSet<String>,
    changed: bool,
    /// Paths to look at again at the next scan.
    retry: Dirty,
    /// Items that may be missing from disk (those not `seen` are).
    candidates: HashMap<u64, Item>,
    /// Full scan: the local base by lowercase folder path (taken by `walk`).
    preload: Option<HashMap<String, Vec<Item>>>,
    /// Folders that could not be listed: what they hold is not "missing".
    unreadable: Vec<String>,
    /// Entries looked at (listed or opened), entries opened.
    entries: u64,
    opened: u64,
    moves: Vec<(u64, String, String, String, PathBuf)>,
    modified: Vec<(u64, PathBuf, String)>,
    replaced: Vec<(u64, PathBuf, String)>,
    hydrate: Vec<PathBuf>,
    dehydrate: Vec<(PathBuf, String)>,
}

impl Scan {
    fn retry(&mut self, rel: &str) {
        self.retry.add(rel, false);
    }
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

/// (`dir`, `name`) of a relative path.
fn split_rel(rel: &str) -> (&str, &str) {
    rel.rsplit_once('/').unwrap_or(("", rel))
}

/// `abs` relative to `root` (`/`-separated, case-insensitive prefix like NTFS; `""` for the
/// root itself), None if outside.
pub fn rel_under(root: &Path, abs: &Path) -> Option<String> {
    let (r, s) = (root.to_string_lossy(), abs.to_string_lossy());
    let r = r.trim_start_matches("\\\\?\\").trim_end_matches('\\');
    let s = s.trim_start_matches("\\\\?\\").trim_end_matches('\\');
    if s.len() < r.len() || !s.is_char_boundary(r.len()) || !s[..r.len()].eq_ignore_ascii_case(r) {
        return None;
    }
    let rest = &s[r.len()..];
    if rest.is_empty() {
        return Some(String::new());
    }
    rest.strip_prefix('\\').map(|p| p.replace('\\', "/"))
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
            cf::remove_file(&e.path())?;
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

/// Same, from a FILETIME (100 ns since 1601) of a directory listing. A date in the future
/// (clock skew, file from another device: EDGE-MT-01) is not "being written": it would be
/// left for the next scan forever.
fn recently_written_ft(last_write: i64) -> bool {
    let now = cf::filetime(0) + now_100ns();
    (0..SETTLE.as_nanos() as i64 / 100).contains(&(now - last_write))
}

fn now_100ns() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| (d.as_nanos() / 100) as i64)
        .unwrap_or(0)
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
        if let Ok(rows) = local.load_hydrated() {
            shared.hydrated.load(rows);
        }
        let applied_seq = local
            .meta_get("applied_seq")
            .ok()
            .flatten()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        Self {
            retry_paths: Dirty::default(),
            last_full: None,
            applied_seq,
            full_apply: false,
            revisit: HashSet::new(),
            revisit_rounds: HashMap::new(),
            settling: false,
            settling_since: None,
            last_scan: ("none", 0, 0),
            last_items: None,
            new_local_dirs: Vec::new(),
            items_stale: false,
            drives_down: drives::DrivesDown::default(),
            last_shares: None,
            sharings_changed: false,
            drive_retry: None,
            links: local
                .meta_get("drive_links")
                .ok()
                .flatten()
                .and_then(|v| serde_json::from_str(&v).ok())
                .unwrap_or_default(),
            refused_paths: HashSet::new(),
            rights: local
                .meta_get("rights")
                .ok()
                .flatten()
                .and_then(|v| serde_json::from_str(&v).ok())
                .unwrap_or_default(),
            last_evict: None,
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

    /// Looks at the given local work (notified paths, or everything) and queues the local
    /// changes found. Returns whether paths are left to look at again soon (kept for the next
    /// scan).
    pub fn scan(&mut self, work: Dirty) -> Result<bool> {
        let t = Instant::now();
        let full = work.full;
        self.settling = false;
        self.local.begin()?;
        let r = self.scan_inner(work);
        let c = self.local.commit();
        let cx = r?;
        c?;
        let ms = t.elapsed().as_millis() as u64;
        self.last_scan = (if full { "full" } else { "paths" }, cx.entries, ms);
        if full || ms > 1000 {
            tracing::info!(
                full,
                entries = cx.entries,
                opened = cx.opened,
                ms,
                "local scan"
            );
        } else {
            tracing::debug!(entries = cx.entries, opened = cx.opened, ms, "local scan");
        }
        let retry = !cx.retry.is_empty();
        self.retry_paths.merge(cx.retry);
        Ok(retry)
    }

    fn scan_inner(&mut self, work: Dirty) -> Result<Scan> {
        let mut cx = if work.full {
            self.scan_full()?
        } else {
            self.scan_paths(work)?
        };
        self.finish_scan(&mut cx)?;
        Ok(cx)
    }

    /// Walks the whole sync root (startup, lost notifications, periodic safety net).
    fn scan_full(&mut self) -> Result<Scan> {
        let mut cx = Scan::default();
        // The local base read once (one query instead of one per folder), by folder.
        let all = self.local.all()?;
        let mut by_dir: HashMap<String, Vec<Item>> = HashMap::new();
        for it in &all {
            by_dir
                .entry(split_rel(&it.rel).0.to_lowercase())
                .or_default()
                .push(it.clone());
        }
        cx.preload = Some(by_dir);
        let root = self.root.clone();
        self.walk(&root, "", ROOT_DIR_ID, None, true, &mut cx)?;
        cx.preload = None;
        for it in all {
            cx.candidates.entry(it.ino).or_insert(it);
        }
        Ok(cx)
    }

    /// Looks at the notified paths only (and walks the folders that appeared or moved).
    fn scan_paths(&mut self, work: Dirty) -> Result<Scan> {
        let mut cx = Scan::default();
        let mut round: Vec<(String, bool)> = work.paths.into_values().collect();
        // A notification for the root itself (its attributes): nothing to look at unless deep.
        if round.iter().any(|(p, d)| p.is_empty() && *d) {
            return self.scan_full();
        }
        round.retain(|(p, _)| !p.is_empty());
        for _ in 0..64 {
            if round.is_empty() {
                break;
            }
            // Below a folder walked deep: covered by that walk.
            let deep: Vec<String> = round
                .iter()
                .filter(|(_, d)| *d)
                .map(|(p, _)| p.to_lowercase())
                .collect();
            round.retain(|(p, _)| {
                let l = p.to_lowercase();
                !deep.iter().any(|d| is_under(&l, d))
            });
            // By folder: lowercase dir → (dir, lowercase name → (name, deep)).
            type Names = HashMap<String, (String, bool)>;
            let mut groups: HashMap<String, (String, Names)> = HashMap::new();
            for (rel, d) in round.drain(..) {
                let (dir, name) = split_rel(&rel);
                let e = groups
                    .entry(dir.to_lowercase())
                    .or_insert_with(|| (dir.to_owned(), HashMap::new()))
                    .1
                    .entry(name.to_lowercase())
                    .or_insert_with(|| (name.to_owned(), false));
                e.1 |= d;
            }
            let mut next = Vec::new();
            let mut groups: Vec<(String, Names)> = groups.into_values().collect();
            groups.sort_by(|a, b| a.0.cmp(&b.0));
            for (dir, names) in groups {
                let Some(dir_id) = self.dir_id_of(&dir)? else {
                    // Folder not known (new, or renamed in the same batch): look at it, walked
                    // with its content if it is new.
                    next.push((dir, true));
                    continue;
                };
                if names.len() > LIST_ABOVE {
                    let only: HashMap<String, bool> =
                        names.iter().map(|(l, (_, d))| (l.clone(), *d)).collect();
                    let abs = self.abs(&dir);
                    self.walk(&abs, &dir, &dir_id, Some(&only), false, &mut cx)?;
                } else {
                    let mut names: Vec<(String, bool)> = names.into_values().collect();
                    names.sort();
                    for (name, d) in names {
                        self.visit_path(&dir, &dir_id, &name, d, &mut cx)?;
                    }
                }
            }
            round = next;
        }
        Ok(cx)
    }

    /// Server id of the folder recorded at `dir` (`""`: the root), if it is known.
    fn dir_id_of(&self, dir: &str) -> Result<Option<String>> {
        if dir.is_empty() {
            return Ok(Some(ROOT_DIR_ID.to_owned()));
        }
        let Some(it) = self.local.by_rel(dir)?.filter(|i| i.is_dir) else {
            return Ok(None);
        };
        Ok(self
            .store
            .node_by_ino(it.ino)?
            .filter(|n| !n.trashed && n.is_dir())
            .map(|n| n.id))
    }

    /// Looks at one notified entry `dir/name` (gone: the item recorded there is a candidate
    /// for deletion).
    fn visit_path(
        &mut self,
        dir: &str,
        dir_id: &str,
        name: &str,
        deep: bool,
        cx: &mut Scan,
    ) -> Result<()> {
        let rel = join(dir, name);
        let known = self.local.by_rel(&rel)?;
        if let Some(it) = &known {
            cx.candidates.entry(it.ino).or_insert_with(|| it.clone());
        }
        if let Some(e) = cf::stat_entry(&self.abs(&rel)) {
            self.visit(dir, dir_id, &e, known.as_ref(), deep, cx)?;
        }
        Ok(())
    }

    /// Lists folder `dir_rel` and looks at its entries (`only`: these lowercase names only,
    /// with their own `deep`); `deep`: sub-folders are walked too.
    fn walk(
        &mut self,
        dir: &Path,
        dir_rel: &str,
        dir_id: &str,
        only: Option<&HashMap<String, bool>>,
        deep: bool,
        cx: &mut Scan,
    ) -> Result<()> {
        let mut entries = match cf::list_dir(dir) {
            Ok(e) => e,
            Err(e) => {
                tracing::warn!("scan {}: {e:#}", dir.display());
                cx.unreadable.push(dir_rel.to_owned());
                if !dir_rel.is_empty() {
                    cx.retry.add(dir_rel, true);
                } else {
                    cx.retry.full = true;
                }
                return Ok(());
            }
        };
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        let kids = match cx.preload.as_mut() {
            Some(m) => m.remove(&dir_rel.to_lowercase()).unwrap_or_default(),
            None => self.local.children_of(dir_rel)?,
        };
        let known: HashMap<String, Item> = kids
            .into_iter()
            .map(|it| (split_rel(&it.rel).1.to_lowercase(), it))
            .collect();
        for e in &entries {
            let lname = e.name.to_lowercase();
            let d = match only {
                None => deep,
                Some(m) => match m.get(&lname) {
                    Some(d) => *d,
                    None => continue,
                },
            };
            self.visit(dir_rel, dir_id, e, known.get(&lname), d, cx)?;
        }
        for (lname, it) in known {
            if only.is_none_or(|m| m.contains_key(&lname)) {
                cx.candidates.entry(it.ino).or_insert(it);
            }
        }
        Ok(())
    }

    /// Looks at one entry of folder `dir_rel` (server id `dir_id`); `known`: the item recorded
    /// at its path, if any.
    fn visit(
        &mut self,
        dir_rel: &str,
        dir_id: &str,
        e: &cf::DirEntry,
        known: Option<&Item>,
        deep: bool,
        cx: &mut Scan,
    ) -> Result<()> {
        let name = e.name.clone();
        if ignored(&name) {
            return Ok(());
        }
        let rel = join(dir_rel, &name);
        if !cx.visited.insert(rel.to_lowercase()) {
            return Ok(());
        }
        cx.entries += 1;
        let abs = self.abs(&rel);
        let attrs = e.attrs;
        let is_dir = e.is_dir();
        // Unchanged since it was last seen in sync here (same file id, times, size): nothing
        // to open.
        if let Some(it) = known
            && it.rel == rel
            && !it.dirty
            && it.is_dir == is_dir
            && e.fid != 0
            && it.stamp == Some(e.stamp())
            && !cx.seen.contains(&it.ino)
        {
            if !is_dir {
                cx.seen.insert(it.ino);
                self.note_hydration(it.ino, attrs, e.size);
                self.pin_checks(attrs, &abs, true, cx);
                return Ok(());
            }
            if !deep {
                cx.seen.insert(it.ino);
                return Ok(());
            }
            if let Some(node) = self.store.node_by_ino(it.ino)?.filter(|n| !n.trashed) {
                cx.seen.insert(it.ino);
                return self.walk(&abs, &rel, &node.id, None, true, cx);
            }
        }
        cx.opened += 1;
        let ph = if attrs & cf::ATTR_REPARSE_POINT != 0 {
            match cf::placeholder_info(&abs) {
                Ok(p) => p,
                Err(e) => {
                    tracing::debug!("{e:#}");
                    cx.retry(&rel);
                    return Ok(());
                }
            }
        } else {
            None
        };
        // A regular file at an item's old path was taken for a new version of it ("replaced"),
        // but the item's own placeholder is here: renamed or moved, then a new file was made
        // under the old name (EDGE-MV-05). The placeholder keeps the item; the file at the old
        // path is a new item, looked at again by the next scan.
        if let Some(i) = ph.as_ref().and_then(|p| p.ino)
            && let Some(k) = cx.replaced.iter().position(|r| r.0 == i)
        {
            let (_, _, old_rel) = cx.replaced.remove(k);
            cx.seen.remove(&i);
            cx.retry(&old_rel);
        }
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
                            ..Default::default()
                        })?;
                    }
                    let moved = tracked.as_ref().is_some_and(|it| it.rel != rel);
                    match &tracked {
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
                    // Seen in sync at its place: fingerprint recorded (next walks skip it).
                    if !(moved && elsewhere_in_db)
                        && (is_dir || ph.in_sync)
                        && let Some((fid, stamp)) = ph.stamp
                        && tracked.as_ref().is_none_or(|t| !t.dirty || is_dir)
                    {
                        self.local.set_stamp(ino, fid, stamp)?;
                    }
                    if is_dir {
                        // A folder that moved: its content moved with it (no notification for
                        // the entries inside), walked to record their new paths.
                        if deep || moved || tracked.is_none() {
                            let id = node.id.clone();
                            self.walk(&abs, &rel, &id, None, true, cx)?;
                        }
                    } else {
                        if !ph.in_sync {
                            cx.modified.push((ino, abs.clone(), rel.clone()));
                        }
                        self.note_hydration(ino, attrs, e.size);
                        self.pin_checks(attrs, &abs, ph.in_sync, cx);
                    }
                    return Ok(());
                }
                _ => {
                    // Its node is gone or trashed. Still tracked: deleted on the server,
                    // `apply_remote` removes an in-sync copy. Not tracked (restored from the
                    // Recycle Bin after a local deletion) or modified: it becomes a new item.
                    if self.local.get(ino)?.is_some() && (ph.in_sync || is_dir) {
                        return Ok(());
                    }
                    relabel = true;
                }
            }
        }
        // Not a known placeholder. In « Drives partagés »: our shortcuts, or something the
        // account may not add (left on this device, never sent).
        if dir_id == SHARED_DRIVES_DIR_ID {
            if !(e.name.to_lowercase().ends_with(".lnk") && self.links.contains_key(&e.name))
                && self.refused_paths.insert(rel.to_lowercase())
            {
                tracing::warn!(
                    path = rel,
                    "nothing can be added to « Drives partagés »: left on this device, not sent"
                );
                let _ = self.store.log_activity(
                    "local_refused",
                    serde_json::json!({"path": rel, "reason": "nothing can be added to the « Drives partagés » folder"}),
                );
            }
            return Ok(());
        }
        // Created in a read-only shared drive or folder: never sent there, kept in
        // « Récupérés/<name> » (Cloud Files cannot refuse a creation).
        if let Some(dir) = self.read_only_dir(dir_id)? {
            if !is_dir && recently_written_ft(e.last_write) {
                self.settling = true;
                cx.retry(&rel);
                return Ok(());
            }
            if self.recover_created(&abs, &rel, &name, &dir)? {
                cx.changed = true;
            } else {
                cx.retry(&rel);
            }
            return Ok(());
        }
        if !is_dir
            && !relabel
            && let Some(it) = self
                .local
                .by_rel(&rel)?
                .filter(|i| !cx.seen.contains(&i.ino) && !i.is_dir)
        {
            cx.seen.insert(it.ino);
            cx.replaced.push((it.ino, abs, rel));
            return Ok(());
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
                ..Default::default()
            })?;
            cx.seen.insert(node.ino);
            cx.changed = true;
            tracing::info!(path = rel, "directory created locally");
            let id = node.id.clone();
            self.walk(&abs, &rel, &id, None, true, cx)?;
        } else {
            if recently_written_ft(e.last_write) {
                self.settling = true;
                cx.retry(&rel);
                return Ok(());
            }
            let (work, md5, size) = match self.snapshot(&abs) {
                Ok(s) => s,
                Err(e) => {
                    tracing::debug!(path = rel, "not readable yet: {e}");
                    cx.retry(&rel);
                    return Ok(());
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
                ..Default::default()
            })?;
            let r = if relabel {
                cf::set_identity(&abs, node.ino)
            } else {
                cf::convert(&abs, node.ino, false)
            };
            if let Err(e) = r {
                // Retried by the next scan ("regular file at a known path").
                tracing::debug!("convert {}: {e:#}", abs.display());
                cx.retry(&rel);
            }
            cx.seen.insert(node.ino);
            cx.changed = true;
            tracing::info!(
                path = rel,
                bytes = size,
                "file created locally: upload queued"
            );
        }
        Ok(())
    }

    /// Hydrated or not, as a scan found it (content cache, `cache.rs`).
    fn note_hydration(&self, ino: u64, attrs: u32, size: i64) {
        if attrs & (cf::ATTR_RECALL_ON_DATA_ACCESS | cf::ATTR_OFFLINE) != 0 {
            self.shared.hydrated.remove(ino);
        } else {
            self.shared.hydrated.seen(ino, size.max(0) as u64, now());
        }
    }

    /// Automatic eviction of the content cache (see `cache.rs`): least recently used first,
    /// while over `cache_limit_bytes` or under `min_free_bytes`, and what was not used for
    /// `evict_after_days`. Returns (files, bytes) evicted.
    pub fn evict_cache(&mut self) -> Result<(u64, u64)> {
        let s = twake_core::settings::Settings::load(&self.store)?;
        let (mut total, _) = self.shared.hydrated.totals();
        let mut free = if s.min_free_bytes > 0 {
            cf::free_bytes(&self.root)
        } else {
            None
        };
        let cutoff = (s.evict_after_days > 0).then(|| now() - (s.evict_after_days * 86_400) as i64);
        let over = |total: u64, free: Option<u64>| {
            (s.cache_limit_bytes > 0 && total > s.cache_limit_bytes)
                || free.is_some_and(|f| f < s.min_free_bytes)
        };
        if !over(total, free) && cutoff.is_none() {
            return Ok((0, 0));
        }
        let (locked, _) = self.shared.edit_locks.locked();
        let (mut files, mut bytes) = (0u64, 0u64);
        for (ino, u) in self.shared.hydrated.by_age() {
            let old = cutoff.is_some_and(|c| u.at < c);
            if !over(total, free) && !old {
                if cutoff.is_none() {
                    break;
                }
                continue;
            }
            let Some(it) = self.local.get(ino)?.filter(|i| !i.is_dir) else {
                self.shared.hydrated.remove(ino);
                total = total.saturating_sub(u.size);
                continue;
            };
            let Some(node) = self.store.node_by_ino(ino)? else {
                continue;
            };
            // A local change not sent, a document of the office editor: kept.
            if it.dirty
                || locked.contains(&node.id)
                || self.store.keep_fresh_until(&node.id)?.is_some()
                || self.store.is_pinned(&node)?
            {
                continue;
            }
            let abs = self.abs(&it.rel);
            let Ok(md) = std::fs::symlink_metadata(&abs) else {
                continue;
            };
            let a = md.file_attributes();
            if a & (cf::ATTR_RECALL_ON_DATA_ACCESS | cf::ATTR_OFFLINE) != 0 {
                // Dehydrated meanwhile (Explorer, Storage Sense).
                self.shared.hydrated.remove(ino);
                total = total.saturating_sub(u.size);
                continue;
            }
            if a & cf::ATTR_PINNED != 0 {
                continue;
            }
            match cf::placeholder_info(&abs) {
                Ok(Some(ph)) if ph.in_sync && ph.ino == Some(ino) => {}
                _ => continue,
            }
            match cf::dehydrate(&abs) {
                Ok(()) => {
                    self.shared.hydrated.remove(ino);
                    self.record_stamp(ino, &abs)?;
                    total = total.saturating_sub(u.size);
                    free = free.map(|f| f + u.size);
                    files += 1;
                    bytes += u.size;
                    tracing::debug!(path = it.rel, size = u.size, "cache: evicted");
                }
                // Open (exclusive handle refused): the next pass.
                Err(e) => tracing::debug!(path = it.rel, "cache: not evicted now: {e:#}"),
            }
        }
        if files > 0 {
            tracing::info!(
                files,
                bytes,
                limit = s.cache_limit_bytes,
                left = total,
                "cache: evicted least recently used contents"
            );
        }
        Ok((files, bytes))
    }

    /// A local deletion of `node` and, for a folder, of everything below it, deepest first,
    /// as `rm -r` reaches `twake-sync` (the store collapses the ops into the folder's): when
    /// the server modified a file inside meanwhile, the planner brings that file back with its
    /// folders instead of trashing the server version (BUG-EDGE-4, EDGE-DL-01).
    fn trash_local_tree(&mut self, node: &Node) -> Result<Vec<String>> {
        let mut order = Vec::new();
        let mut stack = vec![(node.clone(), false)];
        while let Some((n, expanded)) = stack.pop() {
            if n.is_dir() && !expanded {
                stack.push((n.clone(), true));
                for c in self.store.children(&n.id)? {
                    if !c.trashed {
                        stack.push((c, false));
                    }
                }
            } else {
                order.push(n.ino);
            }
        }
        let mut obsolete = Vec::new();
        for ino in order {
            obsolete.extend(self.store.local_trash(ino, 0.0, false)?);
        }
        Ok(obsolete)
    }

    /// A local move of `ino` into `parent_id` crosses spaces (out of a shared drive, into
    /// another one or the personal drive).
    fn crosses_feeds(&self, ino: u64, parent_id: &str) -> Result<bool> {
        let (Some(n), Some(p)) = (
            self.store.node_by_ino(ino)?,
            self.store.node_by_id(parent_id)?,
        ) else {
            return Ok(false);
        };
        Ok(n.feed != p.feed && p.id != SHARED_DRIVES_DIR_ID)
    }

    /// Contents on this device of what was moved across spaces, copied where `twake-core`
    /// looks for them (its cache table, files in `work\`): if the drive is removed before the
    /// move is sent, the files are kept here as new items from those copies (H3, EDGE-SD-04;
    /// on Linux the content cache holds them). Only hydrated files; the copies go once the
    /// items are in sync again (`drop_upload_copies`).
    fn keep_moved_contents(&mut self, ino: u64, abs: &Path) -> Result<()> {
        let mut stack = vec![(ino, abs.to_owned())];
        while let Some((ino, path)) = stack.pop() {
            let Some(n) = self.store.node_by_ino(ino)? else {
                continue;
            };
            if n.is_dir() {
                for c in self.store.children(&n.id)? {
                    stack.push((c.ino, path.join(&c.name)));
                }
                continue;
            }
            let hydrated = std::fs::metadata(&path).is_ok_and(|m| {
                m.file_attributes() & (cf::ATTR_RECALL_ON_DATA_ACCESS | cf::ATTR_OFFLINE) == 0
            });
            if n.is_tmp() || !hydrated || self.store.pending_upload(ino)?.is_some() {
                continue;
            }
            match self.snapshot(&path) {
                Ok((work, md5, size)) if Some(&md5) == n.md5.as_ref() => {
                    let old = self.store.cache_put(&twake_core::store::CacheEntry {
                        id: n.id.clone(),
                        rev: n.rev.clone(),
                        md5,
                        size,
                        path: work,
                    })?;
                    Self::remove_files(old);
                }
                Ok((work, ..)) => Self::remove_files([work]),
                Err(e) => tracing::debug!(path = %path.display(), "content not copied: {e}"),
            }
        }
        Ok(())
    }

    /// Copies of sent contents (`work\`, kept by `twake-core` in its cache table after an
    /// upload, as on Linux where the cache serves reads): on Windows the content is in the
    /// placeholder, so the copy goes once the item is in sync here with that content, and a few
    /// minutes old (an upload just confirmed may still be needed by a conflict being planned).
    /// Pinned items' copies stay (the store's eviction candidates leave them out). Returns the
    /// number of copies removed.
    pub fn drop_upload_copies(&mut self) -> Result<u64> {
        let mut n = 0;
        for e in self
            .store
            .cache_eviction_candidates_before(now() - 300, 256)?
        {
            let keep = match self.store.node_by_id(&e.id)? {
                Some(node) => {
                    self.store.pending_upload(node.ino)?.is_some()
                        || !self.local.get(node.ino)?.is_some_and(|it| {
                            !it.dirty && it.md5.as_deref() == Some(e.md5.as_str())
                        })
                }
                None => false,
            };
            if keep {
                continue;
            }
            self.store.cache_remove(&e.id)?;
            if Path::new(&e.path).starts_with(&self.work_dir) {
                let _ = std::fs::remove_file(&e.path);
            }
            n += 1;
        }
        if n > 0 {
            tracing::info!(
                copies = n,
                "copies of sent contents removed (content in the placeholders)"
            );
        }
        Ok(n)
    }

    /// "Always keep on this device" / "Free up space" set by Explorer, not carried out yet.
    fn pin_checks(&self, attrs: u32, abs: &Path, in_sync: bool, cx: &mut Scan) {
        let not_local = attrs & (cf::ATTR_RECALL_ON_DATA_ACCESS | cf::ATTR_OFFLINE) != 0;
        if attrs & cf::ATTR_PINNED != 0 && not_local {
            cx.hydrate.push(abs.to_owned());
        }
        if attrs & cf::ATTR_UNPINNED != 0 && !not_local && in_sync {
            let rel = self.shared.rel_of(abs).unwrap_or_default();
            cx.dehydrate.push((abs.to_owned(), rel));
        }
    }

    /// Second half of a scan: moves, modifications, deletions, pin states.
    fn finish_scan(&mut self, cx: &mut Scan) -> Result<()> {
        for (ino, parent_id, name, rel, abs) in std::mem::take(&mut cx.moves) {
            if let Some(why) = self.move_refusal(ino, &parent_id)? {
                if !self.undo_move(ino, &rel, &abs, why)? {
                    cx.retry(&rel);
                }
                continue;
            }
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
                        cx.candidates.remove(&dst.ino);
                        self.local.set_rel(ino, &rel)?;
                        self.local.set_dirty(ino, true)?;
                        tracing::info!(
                            path = rel,
                            "rename over an existing file: new version of the target"
                        );
                    }
                    Err(e) => {
                        tracing::debug!(path = rel, "rename-over source unreadable for now: {e}");
                        cx.retry(&rel);
                        continue;
                    }
                }
            } else {
                let cross = self.crosses_feeds(ino, &parent_id)?;
                self.store.local_move(ino, &parent_id, &name)?;
                self.local.set_rel(ino, &rel)?;
                self.local.set_dirty(ino, true)?;
                tracing::info!(path = rel, "moved/renamed locally");
                if cross {
                    self.keep_moved_contents(ino, &abs)?;
                }
            }
            cx.changed = true;
        }
        for (ino, abs, rel) in std::mem::take(&mut cx.modified) {
            let mut retry = false;
            cx.changed |= self.local_modified(ino, &abs, &mut retry)?;
            if retry {
                cx.retry(&rel);
            }
        }
        for (ino, abs, rel) in std::mem::take(&mut cx.replaced) {
            let mut retry = false;
            cx.changed |= self.local_modified(ino, &abs, &mut retry)?;
            if let Err(e) = cf::convert(&abs, ino, false) {
                tracing::debug!("convert {}: {e:#}", abs.display());
                retry = true;
            }
            if retry {
                cx.retry(&rel);
            }
        }

        // Deletions (with a grace period), handled at the highest missing level.
        let t = now();
        let unreadable = std::mem::take(&mut cx.unreadable);
        let in_unreadable = |rel: &str| {
            unreadable
                .iter()
                .any(|d| d.is_empty() || rel == d || is_under(rel, d))
        };
        let mut missing: Vec<Item> = Vec::new();
        for it in cx.candidates.values() {
            if cx.seen.contains(&it.ino) {
                if it.missing_since.is_some() {
                    self.local.set_missing(it.ino, None)?;
                }
            } else if !in_unreadable(&it.rel) {
                missing.push(it.clone());
            }
        }
        missing.sort_by(|a, b| a.rel.cmp(&b.rel));
        let missing_dirs: Vec<String> = missing
            .iter()
            .filter(|i| i.is_dir)
            .map(|i| i.rel.clone())
            .collect();
        for it in &missing {
            if missing_dirs.iter().any(|d| is_under(&it.rel, d)) {
                continue;
            }
            // Still recorded here? (A move processed above may have changed it.)
            let Some(cur) = self.local.get(it.ino)? else {
                continue;
            };
            if !cur.rel.eq_ignore_ascii_case(&it.rel) {
                continue;
            }
            // Reported removed by the watcher: deleted as soon as the notification has settled.
            // Otherwise (a scan that raced an editor's rename sequence...): the grace period.
            let notified = self.shared.removed_ago(&it.rel);
            let due = match (notified, cur.missing_since) {
                (Some(ago), _) => ago >= REMOVED_SETTLE,
                (None, Some(s)) => t - s >= DELETE_GRACE_S,
                (None, None) => false,
            };
            if !due {
                // A deletion reported by the watcher, settling: recorded before the server's
                // changes are applied (EDGE-DL-01), like a file being written.
                self.settling |= notified.is_some();
                if cur.missing_since.is_none() {
                    self.local.set_missing(it.ino, Some(t))?;
                }
                cx.retry(&it.rel);
                continue;
            }
            // Its file id still exists elsewhere in the sync root (under a name that is not
            // ignored): moved, its notification was lost or not processed yet. Looked at
            // there, not trashed.
            if let Some(fid) = cur.fid
                && let Some(p) = cf::path_of_file_id(&self.root, fid)
                && let Some(r) = self.shared.rel_of(&p)
                && !r.is_empty()
                && !ignored(split_rel(&r).1)
                && !r.eq_ignore_ascii_case(&it.rel)
            {
                tracing::info!(
                    from = it.rel,
                    to = r,
                    "missing item found at another path: looked at there"
                );
                cx.retry.add(&r, true);
                continue;
            }
            if let Some(node) = self.store.node_by_ino(it.ino)?
                && !node.trashed
                && self.protected(&node)?
            {
                // « Drives partagés », a drive root, or in a read-only place: put back (the
                // provider refuses such deletions; this is for those it did not see).
                tracing::warn!(
                    path = it.rel,
                    "deleted locally where the account may not delete: put back"
                );
                let _ = self.store.log_activity(
                    "local_refused",
                    serde_json::json!({"path": it.rel, "reason": "read-only: put back"}),
                );
                self.local.remove_tree(it.ino, &it.rel)?;
                self.revisit.insert(it.ino);
                cx.changed = true;
                continue;
            }
            // A file whose content changed on the server since it was last in sync here (pulled
            // during the grace period, while it was already gone from the disk): deleted vs
            // modified, the server's version comes back, as the planner decides when it sees
            // both (EDGE-DL-07). Recorded now, the deletion would trash the new version.
            if let Some(node) = self.store.node_by_ino(it.ino)?
                && !node.trashed
                && !node.is_dir()
                && !cur.dirty
                && cur.md5.is_some()
                && node.md5.is_some()
                && node.md5 != cur.md5
            {
                tracing::info!(
                    path = it.rel,
                    "deleted locally, changed on the server meanwhile: the server version comes back"
                );
                self.local.remove_tree(it.ino, &it.rel)?;
                self.revisit.insert(it.ino);
                cx.changed = true;
                continue;
            }
            if let Some(node) = self.store.node_by_ino(it.ino)?
                && !node.trashed
            {
                let obsolete = self.trash_local_tree(&node)?;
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
        for (p, rel) in std::mem::take(&mut cx.dehydrate) {
            match cf::dehydrate(&p).and_then(|_| cf::set_pin(&p, CF_PIN_STATE_UNSPECIFIED)) {
                Ok(()) => tracing::info!(path = %p.display(), "dehydrated (free up space)"),
                Err(e) => {
                    tracing::debug!("dehydrate {}: {e:#}", p.display());
                    cx.retry(&rel);
                }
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
            self.settling = true;
            *retry = true;
            return Ok(false);
        }
        // A new change in a read-only place: kept in « Récupérés », the file back to the server
        // version. One already queued before the drive turned read-only stays queued (refused,
        // kept, « Envoyer maintenant / Annuler », P35, EDGE-SD-08), like on Linux.
        if self.store.is_read_only(&node)? && self.store.pending_upload(ino)?.is_none() {
            // Already recovered by twake-core (planner, « Annuler »), its disk copy waiting to
            // be put back to the server version by the next application: not twice.
            if self.shared.reverted.lock().unwrap().0.contains(&ino) {
                return Ok(false);
            }
            return self.recover_modified(&node, &item, abs, retry);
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

    // ---------------------------------------------------------------- read-only places

    /// Folder `dir_id` when changes in it may not be sent (a read-only shared drive or folder),
    /// None otherwise (« Drives partagés » itself is handled apart).
    fn read_only_dir(&self, dir_id: &str) -> Result<Option<Node>> {
        if dir_id == ROOT_DIR_ID || dir_id == SHARED_DRIVES_DIR_ID {
            return Ok(None);
        }
        Ok(self
            .store
            .node_by_id(dir_id)?
            .filter(|d| self.store.is_read_only(d).unwrap_or(false)))
    }

    /// « Drives partagés », a drive root, or an item of a read-only place: the account may not
    /// delete, rename or move it.
    fn protected(&self, node: &Node) -> Result<bool> {
        Ok(node.id == SHARED_DRIVES_DIR_ID
            || node.parent_id.as_deref() == Some(SHARED_DRIVES_DIR_ID)
            || self.store.is_read_only(node)?)
    }

    /// Why moving `ino` into folder `parent_id` may not be sent (None: allowed).
    fn move_refusal(&self, ino: u64, parent_id: &str) -> Result<Option<&'static str>> {
        let Some(node) = self.store.node_by_ino(ino)? else {
            return Ok(None);
        };
        if self.protected(&node)? {
            return Ok(Some("read-only, a shared drive or « Drives partagés »"));
        }
        if parent_id == SHARED_DRIVES_DIR_ID {
            return Ok(Some("nothing can be added to « Drives partagés »"));
        }
        if self.read_only_dir(parent_id)?.is_some() {
            return Ok(Some("the destination is read-only"));
        }
        Ok(None)
    }

    /// A refused local move (the provider refuses them; this is for those it did not see):
    /// the item goes back where the local base has it. True if done.
    fn undo_move(&mut self, ino: u64, rel: &str, abs: &Path, why: &str) -> Result<bool> {
        let Some(it) = self.local.get(ino)? else {
            return Ok(true);
        };
        let back = self.abs(&it.rel);
        if std::fs::symlink_metadata(&back).is_ok() {
            tracing::warn!(
                path = rel,
                to = it.rel,
                "refused move: original name taken, retried"
            );
            return Ok(false);
        }
        match std::fs::rename(abs, &back) {
            Ok(()) => {
                tracing::warn!(
                    path = rel,
                    to = it.rel,
                    "local move refused ({why}): put back"
                );
                let _ = self.store.log_activity(
                    "local_refused",
                    serde_json::json!({"path": rel, "back_to": it.rel, "reason": why}),
                );
                Ok(true)
            }
            Err(e) => {
                tracing::debug!(path = rel, "refused move: put back later: {e}");
                Ok(false)
            }
        }
    }

    /// Name of the read-only place holding `node` (sub-folder of « Récupérés »).
    fn ro_zone_name(&self, node: &Node) -> Result<String> {
        let shares = self.store.shares()?;
        if let Some(sid) = drive_of(&node.feed) {
            return Ok(shares
                .into_iter()
                .find(|s| s.sharing_id == sid)
                .map(|s| s.name)
                .unwrap_or_else(|| sid.to_owned()));
        }
        let mut ids = vec![node.id.clone()];
        ids.extend(self.store.ancestors(node)?.into_iter().map(|a| a.id));
        Ok(shares
            .into_iter()
            .find(|s| s.kind == "folder" && ids.contains(&s.root_id))
            .map(|s| s.name)
            .unwrap_or_else(|| "Lecture seule".into()))
    }

    fn work_path(&mut self) -> PathBuf {
        self.work_counter += 1;
        self.work_dir.join(format!(
            "r-{}-{}-{}",
            std::process::id(),
            now(),
            self.work_counter
        ))
    }

    /// A file or folder created locally in a read-only place (`dir`): moved out of the sync
    /// root into the work folder, then queued as new items of « Récupérés/<place> » (folder
    /// structure kept), placed on disk by the next application. True if done (false: in use,
    /// retried).
    fn recover_created(&mut self, abs: &Path, rel: &str, name: &str, dir: &Node) -> Result<bool> {
        let zone = self.ro_zone_name(dir)?;
        self.recover_into(abs, rel, name, &zone)
    }

    /// Moves `abs` (file or folder) out of the sync root and queues it as a new item of
    /// « Récupérés/<zone> ». True if done (false: in use).
    fn recover_into(&mut self, abs: &Path, rel: &str, name: &str, zone: &str) -> Result<bool> {
        let moved = self.work_path();
        if let Err(e) = std::fs::rename(abs, &moved) {
            tracing::debug!(path = rel, "read-only place: not movable yet: {e}");
            return Ok(false);
        }
        let zone = zone.to_owned();
        let parent = twake_core::recovery::recovered_dir(&mut self.store, Some(&zone))?;
        let is_dir = moved.is_dir();
        let top = twake_core::recovery::recovered_name(&self.store, &parent, name, is_dir)?;
        let files = if is_dir {
            let d = self.store.create_local_dir(&parent, &top)?;
            self.recover_tree(&moved, &d.id)?
        } else {
            let (md5, size) = file_md5(&moved)?;
            let n = self.store.create_local_file(&parent, &top)?;
            self.store.set_local_content(n.ino, size, &md5)?;
            self.store
                .enqueue_upload(n.ino, None, &moved.to_string_lossy(), &md5, size)?;
            1
        };
        let to = format!("{}/{zone}/{top}", twake_core::recovery::RECOVERED_DIR_NAME);
        tracing::warn!(
            path = rel,
            to,
            files,
            "created in a read-only place: kept in « Récupérés »"
        );
        self.store.log_activity(
            "recovered",
            serde_json::json!({"path": to, "from": rel, "name": name, "drive": zone,
                "reason": "created in a read-only shared drive or folder: not sent there, kept in « Récupérés »"}),
        )?;
        Ok(true)
    }

    /// Queues the content of folder `dir` (moved into the work folder) below folder `parent_id`
    /// of the store. Returns the number of files.
    fn recover_tree(&mut self, dir: &Path, parent_id: &str) -> Result<u64> {
        let mut n = 0;
        for e in std::fs::read_dir(dir)? {
            let e = e?;
            let name = e.file_name().to_string_lossy().into_owned();
            if ignored(&name) {
                continue;
            }
            if e.file_type()?.is_dir() {
                let d = self.store.create_local_dir(parent_id, &name)?;
                n += self.recover_tree(&e.path(), &d.id)?;
            } else {
                let (md5, size) = file_md5(&e.path())?;
                let f = self.store.create_local_file(parent_id, &name)?;
                self.store.set_local_content(f.ino, size, &md5)?;
                self.store
                    .enqueue_upload(f.ino, None, &e.path().to_string_lossy(), &md5, size)?;
                n += 1;
            }
        }
        Ok(n)
    }

    /// New local content of a file of a read-only place: the content goes to
    /// « Récupérés/<place> » (sent as a new file of the personal drive), the file on disk
    /// goes back to the server version.
    fn recover_modified(
        &mut self,
        node: &Node,
        item: &Item,
        abs: &Path,
        retry: &mut bool,
    ) -> Result<bool> {
        if item.md5.is_some() && file_md5(abs).ok().map(|(m, _)| m) == item.md5 {
            // Same content as the synced one (metadata change only): back in sync.
            let _ = cf::set_in_sync(abs);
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
        // The disk first (the file may be in use): only then is the content queued.
        let is_ph = cf::placeholder_info(abs).ok().flatten().is_some();
        let reverted = if is_ph {
            cf::update(abs, node, true).map_err(|e| e.to_string())
        } else {
            cf::remove_file(abs).map_err(|e| e.to_string())
        };
        if let Err(e) = reverted {
            tracing::debug!(path = item.rel, "read-only place: not revertable yet: {e}");
            Self::remove_files([work]);
            *retry = true;
            return Ok(false);
        }
        if is_ph {
            let _ = cf::set_readonly(abs, true);
            self.local
                .set_synced(node.ino, node.md5.as_deref(), &node.rev)?;
            self.record_stamp(node.ino, abs)?;
        } else {
            self.local.remove(node.ino)?;
            self.revisit.insert(node.ino);
        }
        let zone = self.ro_zone_name(node)?;
        let ino = twake_core::recovery::recover_file(
            &mut self.store,
            Some(&zone),
            &node.name,
            &work,
            &md5,
            size,
        )?;
        let to = self
            .store
            .node_by_ino(ino)?
            .map(|r| self.store.path_of(&r))
            .transpose()?;
        tracing::warn!(path = item.rel, to = ?to, "modified in a read-only place: kept in « Récupérés », server version back");
        self.store.log_activity(
            "recovered",
            serde_json::json!({"path": to, "from": item.rel, "name": node.name, "size": size,
                "drive": zone, "reason": "modified in a read-only shared drive or folder: the \
                server version stays, yours is kept in « Récupérés »"}),
        )?;
        Ok(true)
    }

    /// After a change of rights (a drive or folder turned read-only or writable), and once at
    /// startup: the read-only attribute of the files of the places concerned follows.
    pub fn apply_rights(&mut self) -> Result<()> {
        let mut now: Vec<(String, bool)> = self
            .store
            .shares()?
            .into_iter()
            .filter(|s| s.kind != "owned_drive")
            .map(|s| (s.sharing_id, s.read_only))
            .collect();
        now.sort();
        if now == self.rights {
            return Ok(());
        }
        // Changed since last time (kept in vfs.db: rights changed while the service was stopped
        // count too), or new and read-only.
        let changed: Vec<String> = now
            .iter()
            .filter(
                |(sid, ro)| match self.rights.iter().find(|(s, _)| s == sid) {
                    Some((_, r)) => r != ro,
                    None => *ro,
                },
            )
            .map(|(sid, _)| sid.clone())
            .collect();
        self.rights = now;
        self.local
            .meta_set("rights", &serde_json::to_string(&self.rights)?)?;
        if changed.is_empty() {
            return Ok(());
        }
        let roots: Vec<String> = self
            .store
            .shares()?
            .into_iter()
            .filter(|s| changed.contains(&s.sharing_id))
            .filter_map(|s| {
                let n = self.store.node_by_id(&s.root_id).ok().flatten()?;
                self.local.get(n.ino).ok().flatten().map(|i| i.rel)
            })
            .collect();
        let mut n = 0;
        for it in self.local.all()? {
            if it.is_dir || !roots.iter().any(|r| is_under(&it.rel, r)) {
                continue;
            }
            let Some(node) = self.store.node_by_ino(it.ino)? else {
                continue;
            };
            let ro = self.store.is_read_only(&node)?;
            if cf::set_readonly(&self.abs(&it.rel), ro).unwrap_or(false) {
                n += 1;
            }
        }
        tracing::info!(
            places = roots.len(),
            files = n,
            "rights changed: read-only attributes updated"
        );
        Ok(())
    }

    /// Shortcuts in « Drives partagés » to the drives shown inside another drive or a shared
    /// folder (P50, ADR 027): created, recreated if gone, removed when the link goes.
    pub fn place_links(&mut self) -> Result<()> {
        let dir = match self.store.node_by_id(SHARED_DRIVES_DIR_ID)? {
            Some(sd) => self.local.get(sd.ino)?.map(|i| self.abs(&i.rel)),
            None => None,
        };
        let mut wanted: HashMap<String, PathBuf> = HashMap::new();
        if dir.is_some() {
            for l in self.store.drive_links()? {
                if self.store.link_target_path(&l)?.is_none() {
                    continue;
                }
                let Some(t) = self.store.node_by_id(&l.target_id)? else {
                    continue;
                };
                if let Some(ti) = self.local.get(t.ino)? {
                    wanted.insert(drives::shortcut_name(&l.name), self.abs(&ti.rel));
                }
            }
        }
        let before = self.links.len();
        let mut dirty = false;
        let stale: Vec<String> = self
            .links
            .keys()
            .filter(|k| !wanted.contains_key(*k))
            .cloned()
            .collect();
        for name in stale {
            if let Some(d) = &dir {
                let _ = cf::remove_file(&d.join(&name));
            }
            tracing::info!(name, "shortcut of « Drives partagés » removed");
            self.links.remove(&name);
            dirty = true;
        }
        if let Some(d) = &dir {
            for (name, target) in wanted {
                let p = d.join(&name);
                if self.links.get(&name) == Some(&target) && p.is_file() {
                    continue;
                }
                let label = format!(
                    "Drive partagé « {} », dans {}",
                    name.trim_end_matches(".lnk"),
                    target.display()
                );
                match drives::create_shortcut(&p, &target, &label) {
                    Ok(()) => {
                        tracing::info!(name, target = %target.display(), "shortcut of « Drives partagés » placed");
                        self.links.insert(name, target);
                        dirty = true;
                    }
                    Err(e) => tracing::warn!(name, "shortcut: {e:#}"),
                }
            }
        }
        if dirty || before != self.links.len() {
            self.local
                .meta_set("drive_links", &serde_json::to_string(&self.links)?)?;
        }
        Ok(())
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

    /// Makes the disk match the remote tree for everything not changed locally: the nodes
    /// written since the last application (incremental), or the whole tree (see module doc).
    pub fn apply_remote(&mut self) -> Result<bool> {
        // Read before the query: rows written in between are seen again next time (harmless).
        let seq = self.store.local_seq()?;
        let mut gone = self.store.take_gone();
        let (reset, reverted_gone) = std::mem::take(&mut *self.shared.reverted.lock().unwrap());
        gone.extend(reverted_gone);
        if !reset.is_empty() {
            self.reset_items(reset)?;
        }
        if self.shared.full_apply.swap(false, Ordering::Relaxed) {
            self.full_apply = true;
        }
        let nodes = if self.full_apply || self.applied_seq <= 0 || seq < self.applied_seq {
            None
        } else {
            Some(self.store.changed_since(self.applied_seq)?)
        }
        .filter(|n| n.len() <= INCREMENTAL_MAX);
        if nodes.as_ref().is_some_and(|n| n.is_empty())
            && gone.is_empty()
            && self.revisit.is_empty()
        {
            return Ok(false);
        }
        let t = Instant::now();
        self.local.begin()?;
        let full = nodes.is_none();
        let r = match nodes {
            None => self.apply_full(),
            Some(nodes) => self.apply_incremental(nodes, gone),
        };
        if r.is_ok() {
            self.applied_seq = seq;
            self.local.meta_set("applied_seq", &seq.to_string())?;
            if full {
                self.full_apply = false;
            }
        }
        self.local.commit()?;
        let ms = t.elapsed().as_millis() as u64;
        if full || ms > 1000 {
            tracing::info!(full, ms, "remote tree applied");
        }
        r
    }

    /// The whole remote tree compared with the disk (first run, resync, safety net).
    fn apply_full(&mut self) -> Result<bool> {
        self.revisit.clear();
        let (mut changed, visible) =
            self.apply_tree(VecDeque::from([(ROOT_DIR_ID.to_owned(), String::new())]))?;
        self.new_local_dirs.clear(); // walked by apply_tree already
        // Remote deletions: items whose node is gone, trashed or unreachable.
        for it in self.local.all()? {
            if visible.contains(&it.ino) {
                continue;
            }
            changed |= self.remove_if_gone(&it)?;
        }
        Ok(changed)
    }

    /// Only the nodes written since the last application, the rows deleted by the feed
    /// (`gone`) and the nodes to apply again (`revisit`).
    fn apply_incremental(&mut self, nodes: Vec<Node>, gone: Vec<u64>) -> Result<bool> {
        let mut changed = false;
        let mut queue: VecDeque<Node> = nodes.into();
        let mut del: Vec<u64> = gone;
        for ino in std::mem::take(&mut self.revisit) {
            match self.store.node_by_ino(ino)? {
                Some(n) => queue.push_back(n),
                None => del.push(ino),
            }
        }
        let mut done = HashSet::new();
        // New placeholders, by folder (one CfCreatePlaceholders call each).
        let mut to_create: HashMap<String, Vec<(Node, String)>> = HashMap::new();
        while let Some(node) = queue.pop_front() {
            if node.id == ROOT_DIR_ID || !done.insert(node.ino) {
                continue;
            }
            if !self.reachable(&node)? {
                del.push(node.ino);
                continue;
            }
            let Some(pid) = node.parent_id.clone() else {
                continue;
            };
            // Hidden (empty "shared with me", shortcut of a shared drive) or a duplicate name:
            // not on disk, as in the full comparison.
            if self
                .store
                .child(&pid, &node.name)?
                .is_none_or(|c| c.ino != node.ino)
            {
                continue;
            }
            if !valid_windows_name(&node.name) {
                if self.warned_names.insert(node.ino) {
                    tracing::warn!(
                        name = node.name,
                        "name not allowed on Windows: kept online only"
                    );
                }
                continue;
            }
            let dir_rel = if pid == ROOT_DIR_ID {
                Some(String::new())
            } else {
                match self.store.node_by_id(&pid)? {
                    Some(p) => match self.local.get(p.ino)? {
                        Some(i) => Some(i.rel),
                        None => {
                            // Folder not on disk yet: placed first, its content with it.
                            if !done.contains(&p.ino) {
                                queue.push_back(p);
                            }
                            None
                        }
                    },
                    None => None,
                }
            };
            let Some(dir_rel) = dir_rel else {
                continue;
            };
            let rel = join(&dir_rel, &node.name);
            let mut batch = Vec::new();
            self.reconcile(&node, &dir_rel, &rel, None, &mut batch, &mut changed)?;
            if !batch.is_empty() {
                to_create.entry(dir_rel).or_default().extend(batch);
            }
        }
        // New folders are filled breadth first, like the full comparison.
        let mut tree = VecDeque::new();
        let mut dirs: Vec<(String, Vec<(Node, String)>)> = to_create.into_iter().collect();
        dirs.sort_by(|a, b| a.0.cmp(&b.0));
        for (dir_rel, batch) in dirs {
            let failed = self.create_batch(&dir_rel, &batch, &mut changed)?;
            for (n, rel) in &batch {
                if n.is_dir() && !failed.contains(&n.id) {
                    tree.push_back((n.id.clone(), rel.clone()));
                }
            }
        }
        tree.extend(std::mem::take(&mut self.new_local_dirs));
        if !tree.is_empty() {
            changed |= self.apply_tree(tree)?.0;
        }
        del.sort_unstable();
        del.dedup();
        for ino in del {
            if let Some(it) = self.local.get(ino)? {
                changed |= self.remove_if_gone(&it)?;
            }
        }
        Ok(changed)
    }

    /// Remote tree below the given folders (server id, path on disk) made to match on disk,
    /// breadth first. Returns (changed, inos visible below them).
    fn apply_tree(
        &mut self,
        mut queue: VecDeque<(String, String)>,
    ) -> Result<(bool, HashSet<u64>)> {
        let mut changed = false;
        let mut visible = HashSet::new();
        let mut folders = 0u64;
        while let Some((dir_id, dir_rel)) = queue.pop_front() {
            // A first sync places ~115 000 items: committed now and then, readers (the RPC
            // server) see the progress.
            folders += 1;
            if folders.is_multiple_of(256) {
                self.local.commit()?;
                self.local.begin()?;
            }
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
                let placed = self.reconcile(
                    &node,
                    &dir_rel,
                    &rel,
                    Some(&mut on_disk),
                    &mut to_create,
                    &mut changed,
                )?;
                // Created below with the other new items of the folder; its sub-folder is
                // walked after (breadth first).
                if node.is_dir()
                    && let Some(r) = placed
                {
                    queue.push_back((node.id.clone(), r));
                }
            }
            if !to_create.is_empty() {
                let failed = self.create_batch(&dir_rel, &to_create, &mut changed)?;
                // Not on disk: its contents are not walked this time.
                queue.retain(|(id, _)| !failed.contains(id));
            }
        }
        Ok((changed, visible))
    }

    /// Makes the disk match `node` (visible at `rel`, in folder `dir_rel`): moved/renamed,
    /// new content, or (not on disk yet) added to `to_create`. `on_disk`: names in the folder,
    /// read once (None: the name is looked up on disk). Returns where it is on disk (None:
    /// not placed).
    fn reconcile(
        &mut self,
        node: &Node,
        dir_rel: &str,
        rel: &str,
        on_disk: Option<&mut Option<HashSet<String>>>,
        to_create: &mut Vec<(Node, String)>,
        changed: &mut bool,
    ) -> Result<Option<String>> {
        let mut placed = Some(rel.to_owned());
        match self.local.get(node.ino)? {
            None if node.is_tmp() => {
                // Created on this device (e.g. a conflict copy not placed yet): its
                // content is local, there is nothing to fetch from the server. Except what a
                // revert put into « Récupérés » (`ops.revert`): written from its upload's
                // content (folders: created), uploaded as any local creation.
                placed = None;
                if self.place_recovered(node, rel)? {
                    *changed = true;
                    placed = Some(rel.to_owned());
                }
            }
            None => {
                let taken = match on_disk {
                    Some(names) => names
                        .get_or_insert_with(|| {
                            std::fs::read_dir(self.abs(dir_rel))
                                .map(|rd| {
                                    rd.filter_map(|e| e.ok())
                                        .map(|e| e.file_name().to_string_lossy().to_lowercase())
                                        .collect()
                                })
                                .unwrap_or_default()
                        })
                        .contains(&node.name.to_lowercase()),
                    None => std::fs::symlink_metadata(self.abs(rel)).is_ok(),
                };
                if taken {
                    // A local item with this name the scan has not registered yet,
                    // or a case clash: leave it, the next cycles sort it out.
                    tracing::debug!(path = rel, "remote item: local name already taken");
                    self.revisit.insert(node.ino);
                    placed = None;
                } else {
                    to_create.push((node.clone(), rel.to_owned()));
                }
            }
            Some(it) => {
                if it.rel != rel {
                    let (from, to) = (self.abs(&it.rel), self.abs(rel));
                    if std::fs::symlink_metadata(&to).is_ok() {
                        tracing::warn!(
                            from = it.rel,
                            to = rel,
                            "remote move: destination name taken locally"
                        );
                        self.revisit.insert(node.ino);
                        placed = Some(it.rel.clone());
                    } else {
                        match std::fs::rename(&from, &to) {
                            Ok(()) => {
                                self.local.move_prefix(&it.rel, rel)?;
                                self.retry_paths.move_prefix(&it.rel, rel);
                                self.shared.dirty.lock().unwrap().move_prefix(&it.rel, rel);
                                *changed = true;
                                tracing::info!(
                                    from = it.rel,
                                    to = rel,
                                    "moved/renamed on the server"
                                );
                            }
                            Err(e) => {
                                tracing::warn!(from = it.rel, to = rel, "remote move failed: {e}");
                                self.revisit.insert(node.ino);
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
                    *changed |= self.remote_content_changed(node, &at)?;
                } else if node.rev != it.rev && !it.dirty {
                    self.local
                        .set_synced(node.ino, it.md5.as_deref(), &node.rev)?;
                }
            }
        }
        Ok(placed)
    }

    /// A local-only item of « Récupérés » (made by `ops.revert`) not on disk yet: a folder is
    /// created, a file written from the content of its pending upload; both become placeholders
    /// not in sync (their creation is queued). True if placed.
    fn place_recovered(&mut self, node: &Node, rel: &str) -> Result<bool> {
        let in_recovered = std::iter::once(node.clone())
            .chain(self.store.ancestors(node)?)
            .any(|n| {
                n.is_dir()
                    && n.parent_id.as_deref() == Some(ROOT_DIR_ID)
                    && n.name == twake_core::recovery::RECOVERED_DIR_NAME
            });
        if !in_recovered {
            return Ok(false);
        }
        let abs = self.abs(rel);
        if std::fs::symlink_metadata(&abs).is_ok() {
            tracing::debug!(path = rel, "recovered item: name taken on disk");
            self.revisit.insert(node.ino);
            return Ok(false);
        }
        let r = if node.is_dir() {
            std::fs::create_dir(&abs)
        } else {
            match self.store.pending_upload(node.ino)? {
                Some(up) if !up.path.is_empty() => std::fs::copy(&up.path, &abs).map(|_| ()),
                _ => return Ok(false), // nothing to write (uploaded meanwhile: placed as any)
            }
        };
        if let Err(e) = r {
            tracing::warn!(path = rel, "recovered item: {e}");
            self.revisit.insert(node.ino);
            return Ok(false);
        }
        if let Err(e) = cf::convert(&abs, node.ino, false) {
            tracing::debug!("convert {}: {e:#}", abs.display());
        }
        self.local.upsert(&Item {
            ino: node.ino,
            rel: rel.to_owned(),
            is_dir: node.is_dir(),
            dirty: true,
            ..Default::default()
        })?;
        if node.is_dir() {
            self.new_local_dirs.push((node.id.clone(), rel.to_owned()));
        }
        tracing::info!(path = rel, "recovered item placed (« Récupérés »)");
        Ok(true)
    }

    /// Items whose local version a revert dropped: removed from disk (their content was saved
    /// into « Récupérés » by the revert) and from the local base, then placed again from the
    /// store (server version) by this application. In use: tried again at the next one.
    fn reset_items(&mut self, inos: Vec<u64>) -> Result<()> {
        let mut again = Vec::new();
        for ino in inos {
            if let Some(it) = self.local.get(ino)? {
                let abs = self.abs(&it.rel);
                if std::fs::symlink_metadata(&abs).is_ok() {
                    let r = if it.is_dir {
                        remove_tree(&abs)
                    } else {
                        cf::remove_file(&abs)
                    };
                    if let Err(e) = r {
                        tracing::warn!(path = it.rel, "revert: local version not removed yet: {e}");
                        again.push(ino);
                        continue;
                    }
                }
                self.local.remove_tree(ino, &it.rel)?;
                tracing::info!(
                    path = it.rel,
                    "revert: local version dropped, server version placed"
                );
            }
            self.revisit.insert(ino);
        }
        if !again.is_empty() {
            self.shared.reverted.lock().unwrap().0.extend(again);
        }
        Ok(())
    }

    /// Creates the placeholders of `items` in folder `dir_rel` in one call, records them (with
    /// their fingerprint: the walks after it, and the notifications of these creations, do not
    /// open them). Returns the server ids not created (retried at the next application).
    fn create_batch(
        &mut self,
        dir_rel: &str,
        items: &[(Node, String)],
        changed: &mut bool,
    ) -> Result<HashSet<String>> {
        let nodes: Vec<&Node> = items.iter().map(|(n, _)| n).collect();
        let ro: HashSet<u64> = nodes
            .iter()
            .filter(|n| !n.is_dir() && self.store.is_read_only(n).unwrap_or(false))
            .map(|n| n.ino)
            .collect();
        let results =
            match cf::create_placeholders(&self.abs(dir_rel), &nodes, &|n| ro.contains(&n.ino)) {
                Ok(r) => r,
                Err(e) => {
                    tracing::warn!("{e:#}");
                    nodes
                        .iter()
                        .map(|_| Err(anyhow::anyhow!("not created")))
                        .collect()
                }
            };
        let mut failed = HashSet::new();
        let mut created: Vec<(String, u64)> = Vec::new();
        for ((node, rel), res) in items.iter().zip(results) {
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
                        ..Default::default()
                    })?;
                    *changed = true;
                    created.push((node.name.to_lowercase(), node.ino));
                    tracing::debug!(path = rel, "placeholder created");
                }
                Err(e) => {
                    tracing::warn!("{e:#}");
                    failed.insert(node.id.clone());
                    self.revisit.insert(node.ino);
                }
            }
        }
        if !created.is_empty() {
            match cf::list_dir(&self.abs(dir_rel)) {
                Ok(entries) => {
                    let by_name: HashMap<String, &cf::DirEntry> =
                        entries.iter().map(|e| (e.name.to_lowercase(), e)).collect();
                    for (lname, ino) in created {
                        if let Some(e) = by_name.get(&lname) {
                            self.local.set_stamp(ino, e.fid, e.stamp())?;
                        }
                    }
                }
                Err(e) => tracing::debug!("{e:#}"),
            }
        }
        Ok(failed)
    }

    /// Removes from disk an item whose node is gone, trashed or unreachable (kept if it holds
    /// local changes). True if something changed.
    fn remove_if_gone(&mut self, it: &Item) -> Result<bool> {
        let gone = match self.store.node_by_ino(it.ino)? {
            None => true,
            Some(n) => !self.reachable(&n)?,
        };
        if !gone {
            return Ok(false);
        }
        // A change of ours still queued for it (a move to another instance's drive whose answer
        // was lost: the server already made the new item, the store adopts it when the move is
        // retried, H5, EDGE-SD-06): the file stays until the queue is done.
        if self.store.has_pending_ops(it.ino)? {
            self.revisit.insert(it.ino);
            return Ok(false);
        }
        let abs = self.abs(&it.rel);
        if std::fs::symlink_metadata(&abs).is_ok() {
            if it.is_dir {
                if has_local_changes(&abs) && self.is_drive_root_rel(&it.rel)? {
                    // A drive left or removed (P51): core already recovered the changes it
                    // knew; what the engine never saw goes to « Récupérés » too, then the
                    // folder goes (EDGE-SD-11).
                    let (_, zone) = split_rel(&it.rel);
                    if !self.recover_unknown(&abs, &it.rel, zone)? {
                        self.revisit.insert(it.ino);
                        return Ok(false);
                    }
                    if let Err(e) = remove_tree(&abs) {
                        tracing::warn!(path = it.rel, "removing: {e}");
                        self.revisit.insert(it.ino);
                        return Ok(false);
                    }
                } else if has_local_changes(&abs) {
                    tracing::warn!(
                        path = it.rel,
                        "deleted on the server but holds local changes: kept"
                    );
                } else if let Err(e) = remove_tree(&abs) {
                    tracing::warn!(path = it.rel, "removing: {e}");
                    self.revisit.insert(it.ino);
                    return Ok(false);
                }
            } else {
                // Unchanged: in sync, or (in-sync state cleared for a moment while it is being
                // hydrated, e.g. by the antivirus right after a rename) same fingerprint as when
                // it was last seen in sync (no write since).
                match cf::placeholder_info(&abs) {
                    Ok(Some(ph))
                        if ph.in_sync
                            || (!it.dirty
                                && it.stamp.is_some()
                                && ph.stamp.map(|s| s.1) == it.stamp) =>
                    {
                        if let Err(e) = cf::remove_file(&abs) {
                            tracing::warn!(path = it.rel, "removing: {e}");
                            self.revisit.insert(it.ino);
                            return Ok(false);
                        }
                    }
                    r => tracing::warn!(
                        path = it.rel,
                        state = ?r.as_ref().ok().and_then(|p| p.as_ref()).map(|p| (p.in_sync, p.stamp)),
                        stamp = ?it.stamp,
                        "deleted on the server but modified locally: kept"
                    ),
                }
            }
        }
        self.local.remove_tree(it.ino, &it.rel)?;
        tracing::info!(path = it.rel, "deleted on the server: removed locally");
        Ok(true)
    }

    /// True if `rel` is a folder directly in « Drives partagés » (a drive root).
    fn is_drive_root_rel(&self, rel: &str) -> Result<bool> {
        let Some(sd) = self.store.node_by_id(SHARED_DRIVES_DIR_ID)? else {
            return Ok(false);
        };
        let Some(sdi) = self.local.get(sd.ino)? else {
            return Ok(false);
        };
        Ok(split_rel(rel).0 == sdi.rel)
    }

    /// Files below folder `abs` (`rel`) not in sync and unknown to the local base (written
    /// after the last scan): moved into « Récupérés/<zone> ». Known ones were recovered by core
    /// (their content is in the work folder). False if something could not be moved yet.
    fn recover_unknown(&mut self, abs: &Path, rel: &str, zone: &str) -> Result<bool> {
        let mut ok = true;
        for e in std::fs::read_dir(abs)?.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if ignored(&name) {
                continue;
            }
            let (path, crel) = (e.path(), join(rel, &name));
            let Ok(md) = e.metadata() else { continue };
            if md.file_attributes() & cf::ATTR_DIRECTORY != 0 {
                ok &= self.recover_unknown(&path, &crel, zone)?;
                continue;
            }
            if matches!(cf::placeholder_info(&path), Ok(Some(ph)) if ph.in_sync)
                || self.local.by_rel(&crel)?.is_some()
            {
                continue;
            }
            ok &= self.recover_into(&path, &crel, &name, zone)?;
        }
        Ok(ok)
    }

    fn remote_content_changed(&mut self, node: &Node, rel: &str) -> Result<bool> {
        let abs = self.abs(rel);
        let ph = match cf::placeholder_info(&abs) {
            Ok(Some(ph)) => ph,
            Ok(None) => return Ok(false), // replaced locally: the scan sees it
            Err(e) => {
                tracing::debug!("{e:#}");
                self.revisit.insert(node.ino);
                return Ok(false);
            }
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
                if hydrated {
                    self.shared.hydrated.remove(node.ino);
                }
                self.local
                    .set_synced(node.ino, node.md5.as_deref(), &node.rev)?;
                self.record_stamp(node.ino, &abs)?;
                tracing::info!(
                    path = rel,
                    "content changed on the server: placeholder updated"
                );
                if self.store.is_read_only(node)? {
                    let _ = cf::set_readonly(&abs, true);
                }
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
                self.revisit.insert(node.ino);
                Ok(false)
            }
        }
    }

    /// Records the fingerprint of the placeholder of `ino` after the engine changed it (in sync):
    /// the notification of that change then costs one look, and walks skip it.
    fn record_stamp(&self, ino: u64, abs: &Path) -> Result<()> {
        if let Ok(Some(ph)) = cf::placeholder_info(abs)
            && ph.in_sync
            && ph.ino == Some(ino)
            && let Some((fid, stamp)) = ph.stamp
        {
            self.local.set_stamp(ino, fid, stamp)?;
        }
        Ok(())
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
                    self.record_stamp(it.ino, &abs)?;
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

    /// Reads the sharings again (rights, drives added or removed). Network and auth errors
    /// stop the cycle; another error is logged (the feeds go on).
    fn refresh_shares(&mut self, client: &Client) -> twake_core::Result<()> {
        match discover_shares(client, &mut self.store) {
            Ok(_) => {
                self.last_shares = Some(Instant::now());
                Ok(())
            }
            Err(e) if e.is_network() || e.is_auth() => Err(e),
            Err(e) => {
                tracing::warn!("sharings: discovery failed: {e}");
                Ok(())
            }
        }
    }

    /// Pulls every feed: the personal drive, then each shared drive (H4, P34: a drive that
    /// cannot be read waits, the others go on). Returns (changes, owners whose deletions wait).
    fn pull_feeds(&mut self, client: &Client) -> twake_core::Result<(u64, HashSet<String>)> {
        let mut pulled = 0;
        // Owners (instances) with a drive unavailable (not refused): the deletions reported by
        // their other drives wait (the item may have moved into the unreadable one).
        let mut blocked: HashSet<String> = HashSet::new();
        for feed in self.store.feeds_to_pull()? {
            let sid = drive_of(&feed).map(str::to_owned);
            let page = if sid.is_some() { sync::PAGE_SIZE } else { 2000 };
            match sync::pull_feed(client, &mut self.store, &feed, page) {
                Ok(p) => {
                    pulled += p.changes;
                    match &sid {
                        Some(sid) => self.drives_down.up(&self.store, sid),
                        // A drive inside a folder shared with us is known before its own
                        // feed would be read (P50).
                        None => refresh_links(&mut self.store)?,
                    }
                }
                // A drive we lost access to (revoked, deleted): the sharings are read now (the
                // drive is retired, local changes recovered). Still listed: refused (rights
                // changed, revocation not propagated yet), named in the status.
                Err(e)
                    if sid.is_some()
                        && matches!(
                            e,
                            twake_core::Error::NotFound(_)
                                | twake_core::Error::Http { status: 403, .. }
                        ) =>
                {
                    tracing::warn!(feed, "shared drive refused ({e}): checking the sharings");
                    discover_shares(client, &mut self.store)?;
                    if let Some(share) = share_of(&self.store, sid.as_deref().unwrap_or(""))? {
                        // Refused is not a breakdown: the deletions reported by the owner's other
                        // drives do not wait for it (an item moved into a drive we may not read is
                        // gone for us; the server keeps it). Only an unavailable drive holds them
                        // (H4, Ben 2026-12-30: points/contrib-mmaudet.md Q11).
                        let d = self.drives_down.down(&self.store, &share, &e);
                        self.drive_retry = Some(self.drive_retry.map_or(d, |x| x.min(d)));
                    }
                }
                // The owner's server (or the relay to it) in trouble: this drive waits.
                Err(e) if sid.is_some() && e.is_unavailable() => {
                    if let Some(share) = share_of(&self.store, sid.as_deref().unwrap_or(""))? {
                        blocked.insert(Store::owner_key(&share));
                        let d = self.drives_down.down(&self.store, &share, &e);
                        self.drive_retry = Some(self.drive_retry.map_or(d, |x| x.min(d)));
                    }
                }
                Err(e) => return Err(e),
            }
        }
        Ok((pulled, blocked))
    }

    fn remote_cycle(&mut self) -> twake_core::Result<(u64, u64)> {
        let Some(client) = self.client.clone() else {
            return Ok((0, 0));
        };
        let (mut pulled, mut pushed) = (0, 0);
        self.drive_retry = None;
        // Bandwidth limits (settings), as in twake-sync.
        twake_core::settings::Settings::load(&self.store)?.apply_limits();
        // Sharings: at startup, every minute, back online, and on a realtime event.
        let refresh = std::mem::take(&mut self.sharings_changed)
            || self.last_shares.is_none_or(|t| t.elapsed() >= SHARES_EVERY);
        let mut shares_checked = refresh;
        if refresh {
            self.refresh_shares(&client)?;
        }
        for round in 0..6 {
            // Edit locks of the office editor: hold back server changes to the files open in
            // the local editor; apply those held for files unlocked or edited since.
            self.store
                .set_edit_locked(self.shared.edit_locks.locked().0);
            let (released, obsolete) = self.store.release_held()?;
            pulled += released.upserts + released.deletes;
            Self::remove_files(obsolete);
            let (n, blocked) = self.pull_feeds(&client)?;
            pulled += n;
            // Deletions reported by the drives' feeds, after every creation and update of the
            // round (moves between two drives of one owner keep their row, H2).
            let (applied, obsolete) = self.store.apply_deferred_deletes(&blocked)?;
            pulled += applied.deletes;
            Self::remove_files(obsolete);
            refresh_links(&mut self.store)?;
            // Changed on both sides: the planner decides (conflict copy of the local version,
            // server name wins, restore…), as in twake-sync.
            // (Network reachable here: the public name is looked up once, then kept.)
            let who = self.who(&client);
            // Edits held in a read-only place (refused, P35): the planner may recover them into
            // « Récupérés » (changed on the server too); the file then goes back to the server
            // version on disk, like after « Annuler » (not recovered a second time).
            let mut held = Vec::new();
            for op in self.store.ops(false)? {
                if op.kind == "upload"
                    && matches!(op.state.as_str(), "pending" | "refused" | "conflict")
                    && let Some(n) = self.store.node_by_ino(op.ino)?
                    && self.store.is_read_only(&n)?
                {
                    held.push(op.ino);
                }
            }
            let (plan, obsolete) = self.store.plan(&who)?;
            if plan.changed() {
                tracing::info!(?plan, "planner");
            }
            let mut reset = Vec::new();
            for ino in held {
                if self.store.pending_upload(ino)?.is_none() {
                    reset.push(ino);
                }
            }
            if !reset.is_empty() {
                self.shared.note_reverted(&reset, &[]);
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
            if r.refused > 0 && !shares_checked {
                // A shared drive refused a write: are we read-only there now? (The planner then
                // keeps a conflicting local version in « Récupérés », P35.)
                shares_checked = true;
                self.refresh_shares(&client)?;
            }
            if r.done == 0 && r.replan == 0 {
                break;
            }
            if round == 5 {
                tracing::warn!("still changing after 6 rounds, continuing at the next cycle");
            }
        }
        self.store.clear_refused_alerts()?;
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
                // The original comes back as a placeholder of the server version (at the
                // next application: it is not a changed node).
                self.local.remove(c.orig_ino)?;
                self.revisit.insert(c.orig_ino);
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
                ..Default::default()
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
    fn after_successful_cycle(&mut self, changed: bool, last_quota: &mut Option<Instant>) {
        self.shared
            .set_figure("offline_since", serde_json::Value::Null);
        self.shared
            .set_figure("last_sync_at", serde_json::json!(twake_core::util::now_s()));
        // The tree count walks the whole tree (≈ 0.5 s on 115 000 items): at most every 30 s.
        if changed {
            self.items_stale = true;
        }
        if self.items_stale
            && self
                .last_items
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(30))
            && let Ok(t) = self.store.tree_stats()
        {
            self.items_stale = false;
            self.last_items = Some(Instant::now());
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
        // Same fields as `twake-sync`'s status.json (the app reads either), plus the Windows ones.
        let (cache_bytes, cache_files) = self.shared.hydrated.totals();
        let mut v = serde_json::json!({
            "state": state,
            "pending_ops": self.store.pending_ops().unwrap_or(0),
            "failed_ops": self.store.failed_ops().unwrap_or(0),
            "refused_ops": self.store.refused_ops().unwrap_or(0),
            "drives_refused": self.store.refused_by_drive().unwrap_or_default(),
            "conflicts": self.store.conflicts(true).map(|c| c.len()).unwrap_or(0),
            "cache_bytes": cache_bytes,
            "cache_files": cache_files,
            "cache_limit_bytes": self.store.cache_limit().unwrap_or(0),
            "paused": self.shared.paused.load(Ordering::Relaxed),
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
        // Server in trouble while pulling (5xx, 429): cycles tried again after a backoff.
        let mut server_failures: u32 = 0;
        let mut retry_cycle: Option<Duration> = None;
        let mut first = true;
        let mut last_quota: Option<Instant> = None;
        loop {
            let t = Instant::now();
            let started_at = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs_f64())
                .unwrap_or(0.0);
            let mut retry = false;
            // Local work: notified paths, paths left by the previous scan; the whole tree at
            // startup, after lost notifications, and every FULL_SCAN_EVERY (with the whole
            // remote tree: safety net). A wake-up by the server alone does not scan.
            let scan_no = self.shared.scan_started();
            let mut work = self.shared.take_dirty();
            work.merge(std::mem::take(&mut self.retry_paths));
            if self
                .last_full
                .is_none_or(|t| t.elapsed() >= FULL_SCAN_EVERY)
            {
                if self.last_full.is_some() {
                    self.full_apply = true;
                }
                work.full = true;
            }
            if !work.is_empty() {
                let full = work.full;
                match self.scan(work) {
                    Ok(r) => {
                        retry = r;
                        if full {
                            self.last_full = Some(Instant::now());
                        }
                    }
                    Err(e) => {
                        tracing::error!("local scan: {e:#}");
                        retry = true;
                    }
                }
            }
            self.shared.scan_finished(scan_no);
            // Paused: local changes are still queued, nothing goes to or comes from the server.
            let paused = self.shared.paused.load(Ordering::Relaxed);
            // Local files being written: recorded before the server's changes are applied, for
            // a few seconds at most (SETTLE_WAIT_MAX).
            let settling = self.settling
                && self
                    .settling_since
                    .get_or_insert_with(Instant::now)
                    .elapsed()
                    < SETTLE_WAIT_MAX;
            if !self.settling {
                self.settling_since = None;
            }
            let net = if paused || settling {
                Ok((0, 0))
            } else {
                // Seen by the app during a long cycle (a big upload), like `twake-sync`.
                self.write_status(
                    if offline { "offline" } else { "syncing" },
                    serde_json::json!({}),
                );
                self.remote_cycle()
            };
            if paused || self.client.is_none() || net.is_err() {
                // Offline (or no credentials): still reflect what the store knows.
                if let Err(e) = self.apply_remote() {
                    tracing::error!("apply remote changes: {e:#}");
                }
            }
            // Read-only attribute after a change of rights, shortcuts of « Drives partagés ».
            if let Err(e) = self.apply_rights() {
                tracing::error!("read-only attributes: {e:#}");
            }
            if let Err(e) = self.place_links() {
                tracing::error!("shortcuts of « Drives partagés »: {e:#}");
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
                    server_failures = 0;
                    ("syncing", pulled, pushed)
                }
                Err(e) if e.is_network() => {
                    // Back online: the sharings are read again (a drive may be gone meanwhile).
                    self.last_shares = None;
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
                    // A server in trouble (5xx, 429 while pulling): tried again after a backoff
                    // (Retry-After when given), like `twake-sync` (EDGE-ER-03).
                    if e.is_unavailable() {
                        let delay = ops::retry_delay(server_failures as i64, e.retry_after());
                        server_failures = server_failures.saturating_add(1);
                        retry_cycle = Some(Duration::from_secs_f64(delay));
                    }
                    // auth_expired: the app shows "reconnect your account"; server_unavailable:
                    // retried automatically.
                    let kind = if e.is_auth() {
                        "auth_expired"
                    } else if e.is_unavailable() {
                        "server_unavailable"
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
            // Content cache: automatic eviction, at most every minute; the map of hydrated files
            // saved when it changed.
            if self.shared.evict_now.swap(false, Ordering::Relaxed)
                || self
                    .last_evict
                    .is_none_or(|t| t.elapsed() >= super::cache::EVICT_EVERY)
            {
                self.last_evict = Some(Instant::now());
                if let Err(e) = self.evict_cache() {
                    tracing::error!("cache eviction: {e:#}");
                }
                if let Err(e) = self.drop_upload_copies() {
                    tracing::error!("copies of sent contents: {e:#}");
                }
                if let Some(rows) = self.shared.hydrated.take_changes()
                    && let Err(e) = self.local.save_hydrated(&rows)
                {
                    tracing::error!("saving the hydrated files: {e:#}");
                }
            }
            let mut pending = self.store.pending_ops().unwrap_or(0);
            // Changes held after a server error (5xx, 429): never "up to date" while they wait
            // (BUG-EDGE-5, EDGE-ER-01/02).
            let (mut retrying, retry_at, last_error) =
                self.store.retrying_ops().unwrap_or((0, None, None));
            // Drives that cannot be read: named in the status; the changes waiting for them do
            // not count for the rest (P49): « warning », not « pending », once all else is sent.
            let down = self.drives_down.current(&self.store);
            if !down.is_empty() {
                let feeds: Vec<String> = down.iter().map(|d| drive_feed(&d.sharing_id)).collect();
                (pending, retrying) = self
                    .store
                    .pending_ops_outside(&feeds)
                    .unwrap_or((pending, retrying));
                let names: Vec<String> = down
                    .iter()
                    .map(|d| format!("{} ({})", d.name, d.status))
                    .collect();
                error["warning_kind"] = serde_json::json!("drive_unavailable");
                error["warning"] = serde_json::json!(format!(
                    "Shared drive(s) not reachable, retried automatically: {}",
                    names.join(", ")
                ));
            }
            error["drives_unavailable"] =
                serde_json::json!(down.iter().map(|d| d.json()).collect::<Vec<_>>());
            // Nodes left to apply again (a name not free yet…): tried again shortly, a few times.
            self.revisit_rounds
                .retain(|ino, _| self.revisit.contains(ino));
            let mut fresh_revisit = false;
            for ino in &self.revisit {
                let n = self.revisit_rounds.entry(*ino).or_insert(0);
                *n = n.saturating_add(1);
                fresh_revisit |= *n <= REVISIT_ROUNDS;
            }
            let retry = retry || settling || fresh_revisit;
            let state = match state {
                "syncing" if pending == 0 && !retry && !down.is_empty() => "warning",
                "syncing" if pending == 0 && !retry => "up_to_date",
                "syncing" if retrying > 0 => {
                    error["error_kind"] = serde_json::json!("server_unavailable");
                    error["error"] = serde_json::json!(format!(
                        "The server answered an error for {retrying} change(s), kept on this \
                         device and retried automatically ({})",
                        last_error.clone().unwrap_or_default()
                    ));
                    error["retry_at"] = serde_json::json!(retry_at);
                    "error"
                }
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
                    "realtime": realtime_up, "hydrating": self.hydrating.lock().unwrap().len(),
                    "last_scan": {"kind": self.last_scan.0, "entries": self.last_scan.1, "ms": self.last_scan.2}});
            if let (Some(o), Some(e)) = (extra.as_object_mut(), error.as_object()) {
                o.extend(e.clone());
            }
            self.write_status(state, extra);
            // Paused: local changes are still recorded (paths left for the next scan are looked
            // at again shortly), nothing goes to the server.
            let wait = if paused && !retry {
                Duration::from_secs(3600)
            } else if let Some(d) = retry_cycle.take() {
                d
            } else if retry {
                Duration::from_secs(1)
            } else if offline {
                Duration::from_secs(5)
            } else if let Some(d) = self.drive_retry.filter(|_| state == "warning") {
                // A drive that cannot be read: tried again after its backoff.
                Duration::from_secs_f64(d.clamp(1.0, 300.0)).min(if self.poll.is_zero() {
                    Duration::from_secs(300)
                } else {
                    self.poll
                })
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
            let mut sharings_changed = false;
            let mut track = |w: &Wake| {
                if let Wake::Realtime(sig) = w {
                    use twake_core::realtime::Signal;
                    realtime_up = *sig != Signal::Disconnected;
                    // A sharing changed (or events may have been missed): read them again.
                    if matches!(sig, Signal::Doc(_) | Signal::Connected) {
                        sharings_changed = true;
                    }
                }
            };
            if let Some(w) = &wake {
                track(w);
            }
            std::thread::sleep(delay);
            while let Ok(w) = rx.try_recv() {
                track(&w);
            }
            self.sharings_changed |= sharings_changed;
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn dirty_paths_follow_a_move() {
        let mut d = super::Dirty::default();
        d.add("A/P/f.txt", false);
        d.add("A/PX/g.txt", false);
        d.add("A/P", true);
        d.move_prefix("A/p", "A/Q/P");
        let mut got: Vec<_> = d.paths.values().cloned().collect();
        got.sort();
        assert_eq!(
            got,
            vec![
                ("A/PX/g.txt".to_owned(), false),
                ("A/Q/P".to_owned(), true),
                ("A/Q/P/f.txt".to_owned(), false)
            ]
        );
    }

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
            Arc::default(),
        );
        assert!(s.removed_ago("Projets/a.txt").is_none());
        s.note_removed(["Projets\\Vieux".to_string()]);
        assert!(s.removed_ago("Projets/Vieux").is_some());
        assert!(s.removed_ago("projets/vieux/a.txt").is_some()); // below it, case-insensitive
        assert!(s.removed_ago("Projets/Vieux2").is_none());
        assert!(s.removed_ago("Projets").is_none());
    }

    #[test]
    fn dirty_paths() {
        let s = Shared::new(
            PathBuf::from("C:\\Users\\u\\Twake Drive"),
            PathBuf::new(),
            PathBuf::new(),
            Arc::new(AtomicI64::new(0)),
            Arc::default(),
        );
        let ch = |p: &str, removed| super::super::watcher::Change {
            path: p.into(),
            removed,
        };
        // Ignored names alone do not wake the engine; a removal is remembered.
        assert!(!s.note_changes(&[ch("Docs\\~$Plan.docx", false)]));
        assert!(s.note_changes(&[ch("Docs\\Plan.docx", false), ch("Docs\\Vieux.txt", true)]));
        assert!(s.removed_ago("Docs/Vieux.txt").is_some());
        s.mark_dirty("docs/plan.docx", true); // same path, other case: deep added
        let d = s.take_dirty();
        assert!(!d.full);
        assert_eq!(d.paths.len(), 2);
        assert_eq!(
            d.paths.get("docs/plan.docx"),
            Some(&("Docs/Plan.docx".to_string(), true))
        );
        assert!(s.take_dirty().is_empty());
        // Lost notifications: everything.
        assert!(s.note_changes(&[]));
        assert!(s.take_dirty().full);
        let mut a = Dirty::default();
        a.add("x", false);
        let mut b = Dirty::default();
        b.add("X", true);
        b.full = true;
        a.merge(b);
        assert!(a.full && a.paths["x"].1);
    }

    #[test]
    fn rel_paths() {
        let root = Path::new("C:\\Users\\u\\Twake Drive");
        assert_eq!(
            rel_under(root, Path::new("C:\\Users\\u\\Twake Drive\\Docs\\a.txt")).as_deref(),
            Some("Docs/a.txt")
        );
        assert_eq!(
            rel_under(root, Path::new("\\\\?\\c:\\users\\u\\twake drive\\Docs")).as_deref(),
            Some("Docs")
        );
        assert_eq!(rel_under(root, root).as_deref(), Some(""));
        assert_eq!(
            rel_under(root, Path::new("C:\\Users\\u\\Twake Drive2\\a")),
            None
        );
        assert_eq!(
            rel_under(root, Path::new("C:\\$Recycle.Bin\\S-1\\$R1.txt")),
            None
        );
        assert_eq!(split_rel("a/b/c.txt"), ("a/b", "c.txt"));
        assert_eq!(split_rel("c.txt"), ("", "c.txt"));
        assert!(!recently_written_ft(0));
        assert!(recently_written_ft(cf::filetime(0) + now_100ns()));
        // Dated in the future (2100): not being written.
        assert!(!recently_written_ft(cf::filetime(4_102_444_800)));
    }
}
