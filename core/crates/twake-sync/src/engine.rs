//! Sync engine of the mount: one thread pulls the changes feeds (personal drive and shared
//! drives), runs the planner, executes the offline queue (file ops 4 at a time), downloads
//! pinned contents and enforces the cache limit. Woken by FUSE (local change), the realtime
//! WebSocket, the network watcher, the JSON-RPC API, or its timer.
//!
//! Office editor integration (ADR 016): **edit locks** (`edit.begin` / `edit.end`, a lease
//! renewed by the editor and dropped with its RPC connection) hold back server changes to a
//! file open in the local editor; **keep fresh** marks (`cache.keep_fresh`) make the engine
//! download at once the new versions of recently edited documents (Document Server saves).

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use twake_core::api::Client;
use twake_core::cache::ContentCache;
use twake_core::netwatch::{NetEvent, NetState};
use twake_core::store::{Share, Store};
use twake_core::{drive_feed, drive_of, ops, sync};

/// Why the engine thread wakes up.
#[derive(Debug, Clone, Copy)]
pub enum Wake {
    /// A local change was queued (FUSE).
    Local,
    Realtime(twake_core::realtime::Signal),
    Net(NetEvent),
    /// JSON-RPC request (pin, resolve, resume, settings…).
    Api,
}

/// State shared by the FUSE threads, the engine and the JSON-RPC server.
pub struct Shared {
    pub net: NetState,
    /// Inodes being sent right now (xattr "syncing").
    pub inflight: Arc<Mutex<HashSet<u64>>>,
    pub paused: AtomicBool,
    /// Last status written by the engine (JSON object).
    pub status: Mutex<serde_json::Value>,
    pub db_path: PathBuf,
    pub pending_dir: PathBuf,
    pub cache: Arc<ContentCache>,
    pub client: Option<Arc<Client>>,
    /// Figures for the UI merged into the status: `last_sync_at`, `offline_since`, `quota`,
    /// `items`, `pinned_bytes` (JSON object, updated by the engine).
    pub figures: Mutex<serde_json::Value>,
    /// Incremented at each pause/resume: a timed pause only resumes its own pause.
    pub pause_gen: std::sync::atomic::AtomicU64,
    /// Kernel cache invalidation (FUSE notifications).
    pub kernel: crate::kcache::KernelCache,
    /// Background prefetch held because the connection is metered.
    pub prefetch_suspended: AtomicBool,
    /// Edit locks of the office editor (server id -> lease).
    pub edit_locks: EditLocks,
    /// Mount point (absolute), for `item.info {local_path}`.
    pub mountpoint: Mutex<Option<PathBuf>>,
    /// Full-text indexer (`search.query`, `search.status`, `search.reindex`), once started.
    pub index: std::sync::OnceLock<twake_index::indexer::Handle>,
    /// A doctype was just tracked (`replica.track`): read the replicas at the next cycle.
    pub replicas_dirty: AtomicBool,
    tx: Mutex<Option<Sender<Wake>>>,
}

use twake_core::editlock::EditLocks;
pub use twake_core::editlock::{EDIT_LEASE_S, EditLock};

impl Shared {
    pub fn new(
        db_path: PathBuf,
        pending_dir: PathBuf,
        cache: Arc<ContentCache>,
        client: Option<Arc<Client>>,
    ) -> Self {
        Self {
            net: NetState::default(),
            inflight: Arc::default(),
            paused: AtomicBool::new(false),
            status: Mutex::new(serde_json::json!({"state": "starting"})),
            db_path,
            pending_dir,
            cache,
            client,
            figures: Mutex::new(serde_json::json!({})),
            pause_gen: Default::default(),
            kernel: Default::default(),
            prefetch_suspended: AtomicBool::new(false),
            edit_locks: EditLocks::default(),
            mountpoint: Mutex::new(None),
            index: Default::default(),
            replicas_dirty: AtomicBool::new(false),
            tx: Mutex::new(None),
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

    pub fn set_sender(&self, tx: Sender<Wake>) {
        *self.tx.lock().unwrap() = Some(tx);
    }

    pub fn wake(&self, w: Wake) {
        if let Some(tx) = self.tx.lock().unwrap().as_ref() {
            let _ = tx.send(w);
        }
    }

    pub fn wake_local(&self) {
        self.wake(Wake::Local);
    }

    /// Takes or renews the edit lock of `id` for `lease_s` seconds, on behalf of RPC
    /// connection `conn`. Returns the lock.
    pub fn lock_edit(&self, id: &str, conn: u64, lease_s: f64) -> EditLock {
        self.edit_locks.lock(id, conn, lease_s)
    }

    /// Releases the edit lock of `id` (true if there was one); the engine then applies the
    /// server changes held back meanwhile.
    pub fn unlock_edit(&self, id: &str) -> bool {
        let had = self.edit_locks.unlock(id);
        if had {
            self.wake(Wake::Api);
        }
        had
    }

    /// The RPC connection `conn` closed (editor gone): its locks go with it.
    pub fn unlock_conn(&self, conn: u64) -> usize {
        let n = self.edit_locks.unlock_conn(conn);
        if n > 0 {
            tracing::info!(
                conn,
                locks = n,
                "RPC connection closed: edit locks released"
            );
            self.wake(Wake::Api);
        }
        n
    }

    /// Current lock of `id`, if not expired.
    pub fn edit_lock(&self, id: &str) -> Option<EditLock> {
        self.edit_locks.get(id)
    }

    /// Ids under a valid edit lock (expired leases are dropped), and the time left before
    /// the next expiry (the engine wakes up then to apply what was held).
    pub fn edit_locked(&self) -> (HashSet<String>, Option<Duration>) {
        self.edit_locks.locked()
    }
}

pub struct Engine {
    pub shared: Arc<Shared>,
    pub status_path: PathBuf,
    pub poll: Duration,
    pub push: bool,
    pub parallel: usize,
    /// Shared drives whose feed could not be read (server error, or refused while still
    /// listed), by sharing id: the other zones go on, the drive is named in the status (H4).
    pub drives_down: Mutex<std::collections::BTreeMap<String, DriveDown>>,
    /// Last refresh of the replicas of the Twake applications (ADR 033).
    pub replicas_at: Mutex<Option<Instant>>,
}

/// Least interval between two refreshes of the replicas (one changes feed request per
/// tracked doctype), unless a doctype was just tracked.
const REPLICAS_EVERY: Duration = Duration::from_secs(10);

/// A shared drive that cannot be read right now (H4, Ben's P34: the other zones go on).
#[derive(Debug, Clone)]
pub struct DriveDown {
    pub sharing_id: String,
    pub name: String,
    /// HTTP status (502 when the owner's server is down, 403/404 when refused while still
    /// listed), 0 for another error.
    pub status: u16,
    pub since: f64,
    pub error: String,
    failures: u32,
}

impl DriveDown {
    fn json(&self) -> serde_json::Value {
        serde_json::json!({"sharing_id": self.sharing_id, "name": self.name,
            "status": self.status, "since": self.since, "error": self.error})
    }
}

#[derive(Default)]
struct CycleStats {
    pulled: u64,
    pushed: u64,
    planned: twake_core::planner::PlanStats,
    fetched: u64,
    /// Still changing after the last round: run again soon (long chains of ordered moves).
    more: bool,
    /// A shared drive could not be read: try again after this delay (seconds).
    drive_retry: Option<f64>,
}

impl Engine {
    fn client(&self) -> &Client {
        self.shared
            .client
            .as_deref()
            .expect("engine needs a client")
    }

    /// Public name used in conflict copy names (fetched once, cached in `meta`).
    fn who(&self, store: &Store) -> String {
        if let Ok(Some(n)) = store.meta_get("public_name") {
            return n;
        }
        match self.client().public_name() {
            Ok(Some(n)) => {
                let _ = store.meta_set("public_name", &n);
                n
            }
            _ => "Twake Desktop".into(),
        }
    }

    /// Doctypes replicated for the Twake applications offline (ADR 033): read at most every
    /// [`REPLICAS_EVERY`], at once after a `replica.track`. Offline (network, authentication):
    /// the cycle stops like for the files.
    fn refresh_replicas(&self, store: &mut Store) -> twake_core::Result<()> {
        let dirty = self
            .shared
            .replicas_dirty
            .swap(false, std::sync::atomic::Ordering::Relaxed);
        let mut at = self.replicas_at.lock().unwrap();
        if !dirty && at.is_some_and(|t| t.elapsed() < REPLICAS_EVERY) {
            return Ok(());
        }
        match twake_core::replica::refresh_all(self.client(), store) {
            Ok(_) => *at = Some(Instant::now()),
            Err(e) if e.is_network() || e.is_auth() => {
                self.shared
                    .replicas_dirty
                    .fetch_or(dirty, std::sync::atomic::Ordering::Relaxed);
                return Err(e);
            }
            Err(e) => tracing::warn!("replicas: refresh failed: {e}"),
        }
        Ok(())
    }

    /// Pull every feed, plan, push; again while the push did something (our own echoes,
    /// 412 replans), until a cycle has nothing left: "up to date" in both directions.
    fn cycle(&self, store: &mut Store, refresh_shares: bool) -> twake_core::Result<CycleStats> {
        let mut st = CycleStats::default();
        if refresh_shares && let Err(e) = discover_shares(self.client(), store) {
            if e.is_network() || e.is_auth() {
                return Err(e);
            }
            tracing::warn!("sharings: discovery failed: {e}");
        }
        if refresh_shares {
            // Account quota (needs the io.cozy.settings scope of the app's OAuth client).
            match self.client().disk_usage() {
                Ok((used, total)) => self.shared.set_figure(
                    "quota",
                    serde_json::json!({"used_bytes": used, "total_bytes": total}),
                ),
                Err(e) if e.is_network() => return Err(e),
                Err(e) => tracing::debug!("quota not available: {e}"),
            }
        }
        self.refresh_replicas(store)?;
        let mut shares_checked = refresh_shares;
        let settings = twake_core::settings::Settings::load(store)?;
        settings.apply_limits();
        let who = self.who(store);
        let ctx = ops::Ctx {
            cache: Some(&self.shared.cache),
            parallel: self.parallel,
            inflight: Some(self.shared.inflight.clone()),
            who: who.clone(),
        };
        for round in 0..6 {
            // Edit locks of the office editor: hold back server changes to the files open
            // in the local editor; apply those held for files unlocked or edited since.
            store.set_edit_locked(self.shared.edit_locked().0);
            let (released, obsolete) = store.release_held()?;
            st.pulled += released.upserts + released.deletes;
            for p in obsolete {
                let _ = std::fs::remove_file(p);
            }
            // Owners (instances) with a drive that could not be read: the deletions reported
            // by their other drives wait (the item may have moved into the unreadable one).
            let mut blocked: HashSet<String> = HashSet::new();
            for feed in store.feeds_to_pull()? {
                let sid = drive_of(&feed).map(str::to_owned);
                match sync::pull_feed(self.client(), store, &feed, sync::PAGE_SIZE) {
                    Ok(p) => {
                        st.pulled += p.changes;
                        if let Some(sid) = &sid {
                            self.drive_up(store, sid);
                        } else {
                            // A drive inside a folder shared with us is known before its own
                            // feed would be read (P50).
                            refresh_links(store)?;
                        }
                    }
                    // A drive we lost access to (revoked, deleted): check the sharings now
                    // (the drive is retired, local changes recovered). Still listed: refused
                    // (rights changed, a revocation not propagated yet), named in the status.
                    Err(e)
                        if sid.is_some()
                            && matches!(
                                e,
                                twake_core::Error::NotFound(_)
                                    | twake_core::Error::Http { status: 403, .. }
                            ) =>
                    {
                        tracing::warn!(feed, "shared drive refused ({e}): checking the sharings");
                        discover_shares(self.client(), store)?;
                        if let Some(share) = share_of(store, sid.as_deref().unwrap_or(""))? {
                            blocked.insert(Store::owner_key(&share));
                            self.drive_down(store, &share, &e, &mut st);
                        }
                    }
                    // The owner's server (or the relay to it) in trouble: this drive waits,
                    // the personal drive and the other drives go on (H4, P34).
                    Err(e) if sid.is_some() && e.is_unavailable() => {
                        tracing::warn!(
                            feed,
                            "shared drive unavailable ({e}): the other feeds go on"
                        );
                        if let Some(share) = share_of(store, sid.as_deref().unwrap_or(""))? {
                            blocked.insert(Store::owner_key(&share));
                            self.drive_down(store, &share, &e, &mut st);
                        }
                    }
                    Err(e) => return Err(e),
                }
            }
            // Deletions reported by the drives' feeds, after every creation and update of
            // the round (moves between two drives of one owner keep their row, H2).
            let (applied, obsolete) = store.apply_deferred_deletes(&blocked)?;
            st.pulled += applied.deletes;
            for p in obsolete {
                let _ = std::fs::remove_file(p);
            }
            refresh_links(store)?;
            let (plan, obsolete) = store.plan(&who)?;
            for p in obsolete {
                if !store.path_referenced(&p)? {
                    let _ = std::fs::remove_file(p);
                }
            }
            if plan.changed() {
                tracing::info!(?plan, "planner");
            }
            add_plan(&mut st.planned, &plan);
            self.fill_conflict_authors(store)?;
            if !self.push {
                break;
            }
            let r = ops::run_pending(self.client(), store, &ctx)?;
            st.pushed += r.done;
            if r.refused > 0 && !shares_checked {
                // A shared drive refused a write: are we read-only there now? (The planner
                // then keeps a conflicting local version in « Récupérés », P35.)
                shares_checked = true;
                if let Err(e) = discover_shares(self.client(), store) {
                    if e.is_network() || e.is_auth() {
                        return Err(e);
                    }
                    tracing::warn!("sharings: discovery failed: {e}");
                }
            }
            if r.done == 0 && r.replan == 0 {
                break;
            }
            if round == 5 {
                tracing::warn!("still changing after 6 rounds, continuing at the next cycle");
                st.more = true;
            }
        }
        store.clear_refused_alerts()?;
        // Metered connection: uploads go on, background prefetch waits (§ 5.4, setting).
        let metered = self.shared.net.metered() && !settings.prefetch_on_metered;
        if metered
            != self
                .shared
                .prefetch_suspended
                .swap(metered, Ordering::Relaxed)
        {
            tracing::info!(
                metered,
                "pinned prefetch {}",
                if metered { "suspended" } else { "resumed" }
            );
            store.log_activity(
                if metered {
                    "prefetch_suspended"
                } else {
                    "prefetch_resumed"
                },
                serde_json::json!({"reason": "metered"}),
            )?;
        }
        if !metered {
            st.fetched = self.hydrate(store)?;
        }
        self.shared.cache.evict_policy(store, &settings)?;
        Ok(st)
    }

    /// A shared drive could not be read: recorded (activity `drive_unavailable` the first
    /// time), retried after a backoff.
    fn drive_down(&self, store: &Store, share: &Share, e: &twake_core::Error, st: &mut CycleStats) {
        let status = match e {
            twake_core::Error::Unavailable { status, .. } => *status,
            twake_core::Error::Http { status, .. } => *status,
            twake_core::Error::NotFound(_) => 404,
            _ => 0,
        };
        let mut down = self.drives_down.lock().unwrap();
        let entry = down
            .entry(share.sharing_id.clone())
            .or_insert_with(|| DriveDown {
                sharing_id: share.sharing_id.clone(),
                name: share.name.clone(),
                status,
                since: twake_core_now(),
                error: String::new(),
                failures: 0,
            });
        if entry.failures == 0 {
            store
                .log_activity(
                    "drive_unavailable",
                    serde_json::json!({"drive": share.name, "sharing_id": share.sharing_id,
                        "status": status, "error": e.to_string(),
                        "reason": "this shared drive cannot be read: the rest goes on"}),
                )
                .ok();
        }
        entry.status = status;
        entry.error = e.to_string();
        let delay = ops::retry_delay(entry.failures as i64, e.retry_after());
        entry.failures = entry.failures.saturating_add(1);
        st.drive_retry = Some(st.drive_retry.map_or(delay, |d: f64| d.min(delay)));
    }

    /// A shared drive's feed was read: back to normal (activity `drive_available`).
    fn drive_up(&self, store: &Store, sid: &str) {
        if let Some(d) = self.drives_down.lock().unwrap().remove(sid) {
            tracing::info!(drive = %d.name, "shared drive readable again");
            store
                .log_activity(
                    "drive_available",
                    serde_json::json!({"drive": d.name, "sharing_id": d.sharing_id}),
                )
                .ok();
        }
    }

    /// Best-effort author of the current server content of `n` (None when unknown).
    fn author(&self, store: &Store, n: &twake_core::store::Node) -> Option<String> {
        let members: Vec<(String, String)> = store
            .shares()
            .ok()?
            .into_iter()
            .filter_map(|s| Some((s.instance?, s.owner?)))
            .collect();
        let f = self.client().file_meta(drive_of(&n.feed), &n.id).ok()?;
        twake_core::model::author_of(&f.data.attributes, self.client().base_url(), &members)
    }

    /// Author of the server version of open conflicts (`conflicts.list` → `remote.modified_by`),
    /// looked up once per conflict.
    fn fill_conflict_authors(&self, store: &mut Store) -> twake_core::Result<()> {
        let todo: Vec<_> = store
            .conflicts(true)?
            .into_iter()
            .filter(|c| c.modified_by.is_none())
            .collect();
        if todo.is_empty() {
            return Ok(());
        }
        let members: Vec<(String, String)> = store
            .shares()?
            .into_iter()
            .filter_map(|s| Some((s.instance?, s.owner?)))
            .collect();
        let me = self.client().base_url().to_owned();
        for c in todo {
            let by = match store.node_by_ino(c.orig_ino)? {
                Some(n) if !n.is_tmp() => match self.client().file_meta(drive_of(&n.feed), &n.id) {
                    Ok(f) => twake_core::model::author_of(&f.data.attributes, &me, &members),
                    Err(e) if e.is_network() => return Err(e),
                    Err(_) => None,
                },
                _ => None,
            };
            store.set_conflict_author(c.id, by.as_deref().unwrap_or(""))?;
        }
        Ok(())
    }

    /// Downloads the missing or outdated contents of pinned items, and of the documents
    /// marked "keep fresh" by the office editor (4 at a time).
    fn hydrate(&self, store: &mut Store) -> twake_core::Result<u64> {
        let mut total = 0;
        let mut failed: HashSet<u64> = HashSet::new();
        store.clear_keep_fresh(false)?;
        loop {
            let mut todo: Vec<_> = store
                .pinned_to_fetch(64)?
                .into_iter()
                .filter(|n| !failed.contains(&n.ino))
                .collect();
            for n in store.fresh_to_fetch(64)? {
                if !failed.contains(&n.ino) && !todo.iter().any(|t| t.ino == n.ino) {
                    todo.push(n);
                }
            }
            if todo.is_empty() {
                break;
            }
            for chunk in todo.chunks(self.parallel.max(1)) {
                let cache = &self.shared.cache;
                let client = self.client();
                let results: Vec<_> = std::thread::scope(|s| {
                    let hs: Vec<_> = chunk
                        .iter()
                        .map(|n| s.spawn(move || cache.download(client, n)))
                        .collect();
                    hs.into_iter().map(|h| h.join()).collect()
                });
                for (n, r) in chunk.iter().zip(results) {
                    match r {
                        Ok(Ok(e)) => {
                            // An outdated copy was there: a change made on the server.
                            let updated = store.cache_get(&n.id)?.is_some();
                            if let Some(old) = store.cache_put(&e)? {
                                let _ = std::fs::remove_file(old);
                            }
                            if updated {
                                // Who changed it (best effort: one request per new version).
                                let by = self.author(store, n);
                                store.log_activity(
                                    "downloaded",
                                    serde_json::json!({"path": store.path_of(n)?, "size": e.size,
                                        "by": by}),
                                )?;
                            }
                            total += 1;
                        }
                        Ok(Err(e)) if e.is_network() => return Err(e),
                        Ok(Err(e)) => {
                            tracing::error!(name = %n.name, "pinned download failed: {e}");
                            failed.insert(n.ino);
                        }
                        Err(_) => {
                            failed.insert(n.ino);
                        }
                    }
                }
            }
        }
        if total > 0 {
            tracing::info!(files = total, "pinned contents downloaded");
            store.log_activity("pinned_downloaded", serde_json::json!({"files": total}))?;
        }
        Ok(total)
    }

    fn write_status(&self, store: &Store, state: &str, extra: serde_json::Value) {
        let pending = store.pending_ops().unwrap_or(0);
        let failed = store.failed_ops().unwrap_or(0);
        let refused = store.refused_ops().unwrap_or(0);
        let conflicts = store.conflicts(true).map(|c| c.len()).unwrap_or(0);
        let (cache_bytes, cache_files) = store.cache_usage().unwrap_or((0, 0));
        let mut v = serde_json::json!({
            "state": state,
            "pending_ops": pending,
            // Changes refused for good by the server (kept on this device): ops.list --all.
            "failed_ops": failed,
            // Changes refused by a shared drive (read-only?), kept and tried again: one alert
            // per drive (`drives.refused`, « Envoyer maintenant / Annuler », P35).
            "refused_ops": refused,
            "drives_refused": store.refused_by_drive().unwrap_or_default(),
            "conflicts": conflicts,
            "cache_bytes": cache_bytes,
            "cache_files": cache_files,
            "cache_limit_bytes": store.cache_limit().unwrap_or(0),
            "offline": self.shared.net.recently_offline(),
            "paused": self.shared.paused.load(Ordering::Relaxed),
            "at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs_f64()).unwrap_or(0.0),
        });
        if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        if let (Some(o), Some(f)) = (
            v.as_object_mut(),
            self.shared.figures.lock().unwrap().as_object(),
        ) {
            for (k, x) in f {
                if k != "offline_since" || state == "offline" {
                    o.insert(k.clone(), x.clone());
                }
            }
        }
        *self.shared.status.lock().unwrap() = v.clone();
        let tmp = self.status_path.with_extension("json.tmp");
        if std::fs::write(&tmp, v.to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, &self.status_path);
        }
    }

    pub fn run(self, rx: Receiver<Wake>) {
        let mut store = match Store::open(&self.shared.db_path) {
            Ok(s) => s,
            Err(e) => return tracing::error!("engine: {e}"),
        };
        let t0 = Instant::now();
        let mut first = true;
        let mut offline = false;
        let mut realtime_up = false;
        let mut last_shares = Instant::now() - Duration::from_secs(3600);
        // Transient server errors of whole cycles in a row (backoff), and the next retry.
        let mut server_failures: u32 = 0;
        let mut retry_cycle: Option<Duration> = None;
        // The last cycle was cut short while still making progress.
        let mut more = false;
        // A sharing changed (realtime event on io.cozy.sharings, or a reconnection): the
        // sharings are read again at the next cycle (rights, new drives, P6 b).
        let mut sharings_changed = false;
        loop {
            let paused = self.shared.paused.load(Ordering::Relaxed);
            if paused {
                self.write_status(&store, "paused", serde_json::json!({}));
            } else if self.shared.net.os_down() {
                // The OS says there is no network: do not even try (instant, no timeouts).
                if !offline {
                    tracing::warn!("offline (network down), local changes stay queued");
                    offline = true;
                    self.shared
                        .set_figure("offline_since", serde_json::json!(twake_core_now()));
                }
                self.write_status(&store, "offline", serde_json::json!({}));
            } else {
                let t = Instant::now();
                self.write_status(
                    &store,
                    if offline { "offline" } else { "syncing" },
                    serde_json::json!({}),
                );
                // Sharings: at start, every minute, and when back online (a drive may have
                // been revoked meanwhile).
                let refresh = first
                    || offline
                    || std::mem::take(&mut sharings_changed)
                    || last_shares.elapsed() > Duration::from_secs(60);
                let result = self.cycle(&mut store, refresh);
                let gone = store.take_gone();
                self.shared.kernel.invalidate(&store, &gone);
                match result {
                    Ok(st) => {
                        if refresh {
                            last_shares = Instant::now();
                        }
                        self.shared.net.set_online();
                        if offline {
                            tracing::info!("back online");
                            store.log_activity("online", serde_json::json!({})).ok();
                            offline = false;
                        }
                        self.shared
                            .set_figure("offline_since", serde_json::Value::Null);
                        self.shared
                            .set_figure("last_sync_at", serde_json::json!(twake_core_now()));
                        if st.pulled + st.pushed + st.fetched > 0 || first {
                            // Tree size and pinned bytes: full scans, only when something changed.
                            if let Ok(t) = store.tree_stats() {
                                self.shared.set_figure(
                                    "items",
                                    serde_json::json!(t.visible_files + t.visible_dirs),
                                );
                            }
                            if let Ok(b) = store.pinned_bytes() {
                                self.shared.set_figure("pinned_bytes", serde_json::json!(b));
                            }
                        }
                        let pending = store.pending_ops().unwrap_or(0);
                        if st.pulled + st.pushed + st.fetched > 0 || first {
                            tracing::info!(
                                pulled = st.pulled,
                                pushed = st.pushed,
                                fetched = st.fetched,
                                pending,
                                ms = t.elapsed().as_millis() as u64,
                                since_start_ms = t0.elapsed().as_millis() as u64,
                                "up to date"
                            );
                        }
                        server_failures = 0;
                        more = st.more;
                        // Changes held after a server error (5xx, 429): never "up to date"
                        // while they wait (BUG-EDGE-5).
                        let (retrying, retry_at, last_error) =
                            store.retrying_ops().unwrap_or((0, None, None));
                        let mut extra = serde_json::json!({
                            "since_start_s": t0.elapsed().as_secs_f64(), "last_cycle_s": t.elapsed().as_secs_f64(),
                            "pulled": st.pulled, "pushed": st.pushed, "fetched": st.fetched,
                            "planner": st.planned, "realtime": realtime_up});
                        // Drives that could not be read (retired ones are forgotten).
                        let down: Vec<DriveDown> = {
                            let ids: HashSet<String> = store
                                .shares()
                                .unwrap_or_default()
                                .into_iter()
                                .map(|s| s.sharing_id)
                                .collect();
                            let mut d = self.drives_down.lock().unwrap();
                            d.retain(|k, _| ids.contains(k));
                            d.values().cloned().collect()
                        };
                        if let Some(delay) = st.drive_retry {
                            retry_cycle = Some(Duration::from_secs_f64(delay));
                        }
                        extra["drives_unavailable"] =
                            serde_json::json!(down.iter().map(DriveDown::json).collect::<Vec<_>>());
                        // The changes waiting for a drive that cannot be read do not count
                        // for the rest (P49).
                        let (pending, retrying) = if down.is_empty() {
                            (pending, retrying)
                        } else {
                            let feeds: Vec<String> =
                                down.iter().map(|d| drive_feed(&d.sharing_id)).collect();
                            store
                                .pending_ops_outside(&feeds)
                                .unwrap_or((pending, retrying))
                        };
                        if !down.is_empty() {
                            let names: Vec<String> = down
                                .iter()
                                .map(|d| format!("{} ({})", d.name, d.status))
                                .collect();
                            extra["warning_kind"] = serde_json::json!("drive_unavailable");
                            extra["warning"] = serde_json::json!(format!(
                                "Shared drive(s) not reachable, retried automatically: {}",
                                names.join(", ")
                            ));
                        }
                        let state = if pending == 0 && !down.is_empty() {
                            // Everything else is synchronized; the drive is named (H4):
                            // a warning, not an error (P49).
                            "warning"
                        } else if pending == 0 {
                            "up_to_date"
                        } else if retrying > 0 {
                            extra["error_kind"] = serde_json::json!("server_unavailable");
                            extra["error"] = serde_json::json!(format!(
                                "The server answered an error for {retrying} change(s), kept on \
                                 this device and retried automatically ({})",
                                last_error.unwrap_or_default()
                            ));
                            extra["retry_at"] = serde_json::json!(retry_at);
                            "error"
                        } else {
                            "syncing"
                        };
                        self.write_status(&store, state, extra);
                        first = false;
                    }
                    Err(e) if e.is_network() => {
                        self.shared.net.set_offline();
                        if !offline {
                            self.shared
                                .set_figure("offline_since", serde_json::json!(twake_core_now()));
                            tracing::warn!("offline, local changes stay queued: {e}");
                            store
                                .log_activity(
                                    "offline",
                                    serde_json::json!({"error": e.to_string()}),
                                )
                                .ok();
                            offline = true;
                        }
                        self.write_status(&store, "offline", serde_json::json!({}));
                    }
                    Err(e) => {
                        tracing::error!("sync cycle failed: {e}");
                        // A server in trouble (5xx, 429 while pulling): the cycle is tried
                        // again after a backoff, whatever the polling period.
                        if e.is_unavailable() {
                            let delay = ops::retry_delay(server_failures as i64, e.retry_after());
                            server_failures = server_failures.saturating_add(1);
                            retry_cycle = Some(Duration::from_secs_f64(delay));
                        }
                        // auth_expired: the app shows "reconnect your account"; disk_full:
                        // "free some space" (pending folder or cache could not be written);
                        // server_unavailable: retried automatically.
                        let kind = if e.is_auth() {
                            "auth_expired"
                        } else if e.is_unavailable() {
                            "server_unavailable"
                        } else if matches!(&e, twake_core::Error::Io(io)
                            if io.raw_os_error() == Some(libc::ENOSPC))
                        {
                            "disk_full"
                        } else {
                            "service"
                        };
                        self.write_status(
                            &store,
                            "error",
                            serde_json::json!({"error": e.to_string(), "error_kind": kind}),
                        );
                    }
                }
            }
            // Next wake-up: polling timer (short while offline), held ops, any signal.
            let mut wait = if paused || self.shared.net.os_down() {
                Duration::from_secs(3600)
            } else if offline {
                Duration::from_secs(5).min(self.poll.max(Duration::from_secs(1)))
            } else if self.poll.is_zero() {
                Duration::from_secs(24 * 3600)
            } else {
                self.poll
            };
            if !paused {
                if let Some(d) = retry_cycle.take() {
                    wait = wait.min(d);
                }
                if std::mem::take(&mut more) {
                    wait = wait.min(Duration::from_millis(200));
                }
            }
            // Edit lock leases: wake up when one expires (apply what it held back).
            if let (_, Some(left)) = self.shared.edit_locked() {
                wait = wait.min(left + Duration::from_millis(50));
            }
            if !paused && let Ok(Some(t)) = store.next_held_op() {
                let now = twake_core_now();
                wait = wait.min(Duration::from_secs_f64((t - now).max(0.05) + 0.05));
            }
            let wake = match rx.recv_timeout(wait) {
                Ok(w) => Some(w),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            };
            // Debounce: merge a burst (successive saves of a file, a stream of server events).
            let delay = match wake {
                Some(Wake::Local) => Duration::from_millis(500),
                Some(Wake::Realtime(_)) => Duration::from_millis(100),
                Some(Wake::Net(_)) => Duration::from_millis(200),
                Some(Wake::Api) | None => Duration::ZERO,
            };
            let mut track = |w: &Wake| match w {
                Wake::Realtime(sig) => {
                    use twake_core::realtime::Signal;
                    realtime_up = *sig != Signal::Disconnected;
                    // A sharing changed (or events may have been missed): read them again.
                    if matches!(sig, Signal::Doc(_) | Signal::Connected) {
                        sharings_changed = true;
                    }
                }
                Wake::Net(NetEvent::Down) => {
                    store
                        .log_activity("offline", serde_json::json!({"source": "os"}))
                        .ok();
                }
                _ => {}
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

fn twake_core_now() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn add_plan(a: &mut twake_core::planner::PlanStats, b: &twake_core::planner::PlanStats) {
    a.examined += b.examined;
    a.rebased += b.rebased;
    a.content_conflicts += b.content_conflicts;
    a.same_content += b.same_content;
    a.restores += b.restores;
    a.redownloads += b.redownloads;
    a.server_wins += b.server_wins;
    a.name_clashes += b.name_clashes;
}

/// Discovers the sharings the account is a member of, from the sharings kept locally (P6 b):
/// the `io.cozy.sharings` mirror is refreshed first (`GET /sharings/doctype/io.cozy.files`:
/// every sharing with its members, rules and rights; also what the Drive window shows
/// offline), then:
/// - synchronized folder sharings (recipient side): the folder lives in the personal drive
///   (under "Partages reçus"); recorded with its read-only flag (the server does not refuse
///   writes in a read-only folder sharing: they would just never be propagated, so the client
///   refuses them, EACCES);
/// - shared drives (active, with a root): one changes feed each, shown under the local
///   "Drives partagés" folder. A drive that turned read-only holds its pending changes as
///   refused at once (P35), without waiting for the server to refuse them.
pub fn discover_shares(client: &Client, store: &mut Store) -> twake_core::Result<usize> {
    let me = client.base_url().trim_end_matches('/').to_owned();
    let mut n = 0;
    let mut seen: HashSet<String> = HashSet::new();
    let diff = twake_core::mirror::MirrorSpec::sharings().refresh(client, store)?;
    if diff.status != "ok" {
        return Err(twake_core::Error::Http {
            status: 403,
            body: "the sharings cannot be listed".into(),
        });
    }
    if diff.changed() {
        tracing::info!(
            changed = diff.upserted.len(),
            removed = diff.deleted.len(),
            "sharings kept locally updated"
        );
    }
    let all = twake_core::sharings::list(store, twake_core::sharings::Filter::All)?;
    for s in &all {
        let a = &s["attributes"];
        if a["owner"].as_bool() == Some(true) || a["drive"].as_bool() == Some(true) {
            continue;
        }
        if !a["active"].as_bool().unwrap_or(false) {
            continue;
        }
        let sid = s["id"].as_str().unwrap_or_default().to_owned();
        let Some(read_only) = member_read_only(a, &me) else {
            continue;
        };
        seen.insert(sid.clone());
        // The recipient's copy of the shared folder references the sharing.
        let Some(root_id) = shared_root_of(client, &sid)? else {
            continue;
        };
        let name = a["description"].as_str().unwrap_or("").to_owned();
        let was = share_of(store, &sid)?;
        if let Some(b) = &was
            && b.read_only != read_only
        {
            // The owner changed our rights: said in the activity (writes in a read-only
            // shared folder are refused locally from now on, EACCES).
            tracing::info!(folder = %name, read_only, "shared folder: our rights changed");
            store.log_activity(
                if read_only {
                    "share_read_only"
                } else {
                    "share_writable"
                },
                serde_json::json!({"name": name, "sharing_id": sid, "kind": "folder"}),
            )?;
        }
        store.upsert_share(&Share {
            sharing_id: sid,
            kind: "folder".into(),
            root_id,
            name,
            read_only,
            owner: owner_name(a),
            instance: None,
        })?;
        n += 1;
    }
    // Shared drives (what `GET /sharings/drives` lists: active, with a root folder).
    let listed: Vec<serde_json::Value> = all
        .iter()
        .filter(|s| twake_core::sharings::keep(s, twake_core::sharings::Filter::Drives))
        .cloned()
        .collect();
    for s in &listed {
        seen.insert(s["id"].as_str().unwrap_or_default().to_owned());
    }
    // Sharings that disappeared (revoked, left, drive deleted), before the new ones (a drive
    // gone frees its local name). A drive is retired only once its feed refuses us too (a
    // listing glitch must not drop a drive).
    let before: std::collections::HashMap<String, Share> = store
        .shares()?
        .into_iter()
        .map(|s| (s.sharing_id.clone(), s))
        .collect();
    for share in store.shares()? {
        if seen.contains(&share.sharing_id) {
            continue;
        }
        if share.kind == "drive" {
            match client.changes(Some(&share.sharing_id), "0", 1) {
                Ok(_) => {
                    tracing::warn!(drive = %share.name, "drive not listed but still readable: kept");
                    continue;
                }
                Err(twake_core::Error::NotFound(_))
                | Err(twake_core::Error::Http { status: 403, .. }) => {}
                Err(e) => return Err(e),
            }
        }
        tracing::warn!(name = %share.name, kind = %share.kind, "sharing removed: retired locally");
        let (gone, obsolete, _) = twake_core::recovery::retire_share(store, &share)?;
        store.extend_gone(&gone);
        for p in obsolete {
            let _ = std::fs::remove_file(p);
        }
    }
    // Known drives first: they keep their local name (M1, two drives of the same name).
    let mut listed = listed;
    listed.sort_by_key(|s| !before.contains_key(s["id"].as_str().unwrap_or_default()));
    let mut new_drive = false;
    for s in listed {
        let a = &s["attributes"];
        let sid = s["id"].as_str().unwrap_or_default().to_owned();
        let root_id = a["rules"][0]["values"][0]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        if a["owner"].as_bool() == Some(true) {
            // Our own drive: an ordinary folder of the personal drive (same feed), recorded
            // for the moves across its boundary (POST /sharings/drives/move).
            store.upsert_share(&Share {
                sharing_id: sid,
                kind: "owned_drive".into(),
                root_id,
                name: a["description"].as_str().unwrap_or("").to_owned(),
                read_only: false,
                owner: None,
                instance: Some(me.clone()),
            })?;
            n += 1;
            continue;
        }
        let read_only = member_read_only(a, &me).unwrap_or(false);
        let name = a["description"].as_str().unwrap_or("").to_owned();
        if store.last_seq(&drive_feed(&sid))?.is_none() {
            new_drive = true;
        }
        let local = store.drive_local_name(&root_id, &name)?;
        if local != name {
            tracing::info!(drive = %name, local = %local, "another shared drive has this name: shown as");
        }
        store.ensure_drive_root(&sid, &root_id, &local)?;
        // Read-only now (P35, seen in the sharings before any refusal): pending changes held
        // as refused, one alert for the drive.
        if before.get(&sid).is_some_and(|b| !b.read_only) && read_only {
            let until = twake_core_now() + ops::REFUSED_RETRY_S;
            let (k, first) = store.refuse_pending_of_drive(&sid, until)?;
            tracing::warn!(drive = %name, held = k, "shared drive turned read-only");
            store.log_activity(
                "drive_read_only",
                serde_json::json!({"drive": name, "sharing_id": sid, "held": k,
                    "reason": "the owner made this shared drive read-only for you: your \
                               changes stay on this device"}),
            )?;
            if first {
                store.log_activity(
                    "write_refused",
                    serde_json::json!({"drive": name, "sharing_id": sid, "read_only": true,
                        "path": null, "retry_in_s": ops::REFUSED_RETRY_S,
                        "reason": "the shared drive is read-only now: changes kept on this \
                                   device, tried again every 10 minutes"}),
                )?;
            }
        }
        // Writable again (P35): the changes it refused are sent at once.
        if before.get(&sid).is_some_and(|b| b.read_only) && !read_only {
            let k = store.requeue_refused(Some(&sid))?;
            tracing::info!(drive = %name, refused = k, "shared drive writable again");
            store.log_activity(
                "drive_writable",
                serde_json::json!({"drive": name, "sharing_id": sid, "retried": k}),
            )?;
        }
        store.upsert_share(&Share {
            sharing_id: sid,
            kind: "drive".into(),
            root_id,
            name,
            read_only,
            owner: owner_name(a),
            instance: a["members"][0]["instance"]
                .as_str()
                .map(|i| i.trim_end_matches('/').to_owned()),
        })?;
        n += 1;
    }
    if new_drive {
        tracing::info!("sharings: new shared drive(s), first pull follows");
    }
    Ok(n)
}

/// Recomputes the nested shared drives and their links in « Drives partagés » (P50); the rows
/// it drops (a drive found inside a shared folder) go to the kernel invalidation.
pub fn refresh_links(store: &mut Store) -> twake_core::Result<()> {
    let r = store.refresh_drive_links()?;
    store.extend_gone(&r.gone);
    for p in r.obsolete {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

/// The recorded sharing `sid`, if any.
fn share_of(store: &Store, sid: &str) -> twake_core::Result<Option<Share>> {
    Ok(store.shares()?.into_iter().find(|s| s.sharing_id == sid))
}

use twake_core::sharings::{member_read_only, owner_name};

/// Directory of the recipient referencing sharing `sid` (`referenced_by`).
fn shared_root_of(client: &Client, sid: &str) -> twake_core::Result<Option<String>> {
    let v = client.get_json(&format!(
        "/data/io.cozy.sharings/{sid}/relationships/references"
    ));
    let v = match v {
        Ok(v) => v,
        Err(twake_core::Error::NotFound(_)) => return Ok(None),
        Err(twake_core::Error::Http { status: 403, .. }) => return Ok(None),
        Err(e) => return Err(e),
    };
    Ok(v["data"]
        .as_array()
        .and_then(|a| a.iter().find_map(|d| d["id"].as_str().map(str::to_owned))))
}
