//! Background indexer: keeps the index in line with the contents on the device.
//!
//! No hook in the sync engine: every round (a few seconds apart, or at once on [`Handle::wake`])
//! it compares the files whose visible content is on the device (`Store::local_contents`: cache
//! and pending uploads) with what it already did ([`State`], keyed by md5):
//! - a content not done yet, or changed, is extracted and indexed (F1, F3); a content changed
//!   again less than [`REINDEX_DELAY`] after its last indexing waits (a file written all the time);
//! - a file gone from the store (deleted for good, unshared) is dropped from the index (F2);
//!   trashed or hidden files are filtered at query time, renames and moves change nothing;
//! - a content that left the cache stays indexed (P14): it can still be found, the UI says it
//!   needs the network to open; over the size limit the oldest of these go first.
//!
//! The state is persistent: a restart resumes where it stopped (P2). Extraction runs in the
//! sandbox (child process, lowest priority); the writer thread itself has the idle I/O class.

use crate::engine::ContentIndex;
use crate::extract::{Format, format_of};
use crate::sandbox::{ExtractError, Sandbox};
use crate::state::{Entry, MAX_ATTEMPTS, Outcome, State};
use crate::{Paths, Result};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use twake_core::fulltext::LocalContent;
use twake_core::store::Store;

/// A content changed again within this delay of its last indexing waits for the delay (F3).
pub const REINDEX_DELAY: f64 = 60.0;
/// Commit at least this often while indexing (so that searches see the new files).
const COMMIT_EVERY: Duration = Duration::from_secs(5);
const COMMIT_DOCS: usize = 200;

fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Where the indexer finds the contents on the device.
pub trait Contents: Send + Sync {
    /// Files whose visible content may be on the device (the databases only: called at every
    /// round).
    fn candidates(&self, store: &Store) -> Result<Vec<LocalContent>>;
    /// The content can be read now without being downloaded (checked on the contents to index
    /// only).
    fn present(&self, _lc: &LocalContent) -> bool {
        true
    }
    /// Where to read the content, asked just before its extraction. `None`: it left the device since [`Self::present`]
    /// (a batch may last minutes), or is not the one of the database.
    fn locate(&self, lc: &LocalContent) -> Option<PathBuf> {
        self.present(lc).then(|| PathBuf::from(&lc.path))
    }
}

/// The Linux service's contents: its cache and pending uploads ([`Store::local_contents`]),
/// always on the device.
pub struct CacheContents;

impl Contents for CacheContents {
    fn candidates(&self, store: &Store) -> Result<Vec<LocalContent>> {
        Ok(store.local_contents()?)
    }
}

/// A content found absent is not checked again before this delay (a placeholder of the Windows
/// sync root not downloaded: no attribute read at every round).
const ABSENT_RECHECK: Duration = Duration::from_secs(600);

#[derive(Clone)]
pub struct Config {
    pub db_path: PathBuf,
    pub paths: Paths,
    pub sandbox: Sandbox,
    pub contents: Arc<dyn Contents>,
    /// Time between two rounds when nothing wakes the indexer.
    pub round: Duration,
    /// A content changed again within this delay of its last indexing waits (F3; default
    /// [`REINDEX_DELAY`]).
    pub reindex_delay: f64,
}

/// Live figures, for `search.status`.
#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct Status {
    /// Contents waiting to be indexed (last round).
    pub queued: u64,
    /// Content being extracted (server id).
    pub current: Option<String>,
    /// Why the indexer waits (`battery`, `disabled`, `limit`), if it does.
    pub paused: Option<String>,
    /// Documents in the index.
    pub documents: u64,
    pub size_bytes: u64,
    pub limit_bytes: u64,
    pub last_round_at: Option<f64>,
    pub last_error: Option<String>,
}

enum Msg {
    Wake,
    Reindex(Option<String>),
    Recheck,
}

/// Handle shared with the RPC threads.
#[derive(Clone)]
pub struct Handle {
    pub index: Arc<ContentIndex>,
    pub status: Arc<Mutex<Status>>,
    pub paths: Paths,
    tx: Sender<Msg>,
    stop: Arc<AtomicBool>,
}

impl Handle {
    pub fn wake(&self) {
        let _ = self.tx.send(Msg::Wake);
    }
    /// Forgets what was done for `id` (or everything) and indexes again.
    pub fn reindex(&self, id: Option<String>) {
        let _ = self.tx.send(Msg::Reindex(id));
    }
    /// Contents may have come on the device (a placeholder downloaded): the ones found absent
    /// are checked again at the next round, without waiting for [`ABSENT_RECHECK`].
    pub fn recheck_absent(&self) {
        let _ = self.tx.send(Msg::Recheck);
    }
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
        self.wake();
    }
    pub fn counts(&self) -> Result<crate::state::Counts> {
        State::open(&self.paths.state_db())?.counts()
    }
    pub fn failures(&self, limit: usize) -> Result<Vec<(String, String)>> {
        State::open(&self.paths.state_db())?.failures(limit)
    }
}

/// Opens the index and starts the indexer thread.
pub fn spawn(cfg: Config) -> Result<Handle> {
    cfg.paths.create()?;
    let (index, created) = ContentIndex::open(&cfg.paths.tantivy())?;
    let state = State::open(&cfg.paths.state_db())?;
    if created {
        state.clear()?; // new (or wiped) index: nothing indexed any more
    }
    let index = Arc::new(index);
    let (tx, rx) = channel();
    let h = Handle {
        index: index.clone(),
        status: Arc::new(Mutex::new(Status {
            documents: index.num_docs(),
            ..Default::default()
        })),
        paths: cfg.paths.clone(),
        tx,
        stop: Arc::new(AtomicBool::new(false)),
    };
    let h2 = h.clone();
    std::thread::Builder::new()
        .name("indexer".into())
        .spawn(move || {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            crate::sandbox::set_io_idle();
            let mut w = Worker {
                cfg,
                state,
                h: h2,
                settings: Default::default(),
                absent: HashMap::new(),
                writer: None,
            };
            w.run(rx)
        })?;
    Ok(h)
}

struct Worker {
    cfg: Config,
    state: State,
    h: Handle,
    /// Service settings (`index_enabled`, `index_limit_bytes`), read again at each round.
    settings: twake_core::settings::Settings,
    /// Contents found absent ((id, md5) -> when): not checked again before [`ABSENT_RECHECK`].
    absent: HashMap<(String, String), Instant>,
    /// The index writer, kept from one round to the next. Opening one per round started new
    /// threads each time: the allocator gave them new arenas and kept what they freed, and
    /// the service grew by about 100 MB in 10 minutes of edits (BUG-SOAK-1). Dropped after an
    /// error (its uncommitted changes are discarded, like the state's).
    writer: Option<tantivy::IndexWriter>,
}

/// What a round has to do.
#[derive(Debug, Default, PartialEq)]
pub struct Plan {
    /// Contents to index, smallest first (the most files indexed soonest).
    pub index: Vec<LocalContent>,
    /// Ids to drop from the index and the state.
    pub drop: Vec<String>,
    /// Contents that changed too recently (F3): next rounds.
    pub held: usize,
}

/// Compares the contents on the device and the files known with what was done (pure: tested
/// on its own).
pub fn plan(
    local: Vec<LocalContent>,
    known: &HashMap<String, u64>,
    done: &HashMap<String, Entry>,
    now: f64,
    reindex_delay: f64,
) -> Plan {
    let mut p = Plan::default();
    for id in done.keys() {
        if !known.contains_key(id) {
            p.drop.push(id.clone());
        }
    }
    p.drop.sort();
    for lc in local {
        match done.get(&lc.id) {
            Some(e) if e.md5 == lc.md5 => {
                if e.outcome == Outcome::Failed
                    && e.attempts < MAX_ATTEMPTS
                    && e.error.as_deref() == Some(INTERRUPTED)
                {
                    p.index.push(lc); // the service stopped during its extraction
                }
            }
            Some(e) if e.outcome == Outcome::Indexed && now - e.at < reindex_delay => p.held += 1,
            _ => p.index.push(lc),
        }
    }
    p.index
        .sort_by(|a, b| a.size.cmp(&b.size).then_with(|| a.id.cmp(&b.id)));
    p
}

/// Marker written before an extraction, replaced by its outcome: found at startup, the service
/// stopped (or crashed) during it.
const INTERRUPTED: &str = "interrupted";

impl Worker {
    fn run(&mut self, rx: Receiver<Msg>) {
        let mut store: Option<Store> = None;
        loop {
            if self.h.stop.load(Ordering::Relaxed) {
                return;
            }
            if store.is_none() {
                store = Store::open(&self.cfg.db_path).ok();
            }
            let res = match &store {
                Some(s) => self.round(s, &rx),
                None => Err(crate::Error::Other("store not available".into())),
            };
            if let Err(e) = res {
                self.state.rollback();
                self.writer = None;
                tracing::warn!("indexer: {e}");
                self.h.status.lock().unwrap().last_error = Some(e.to_string());
                store = None;
            }
            match rx.recv_timeout(self.cfg.round) {
                Ok(m) => self.handle(m),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            while let Ok(m) = rx.try_recv() {
                self.handle(m);
            }
        }
    }

    /// The kept writer, or a new one.
    fn take_writer(&mut self) -> Result<tantivy::IndexWriter> {
        match self.writer.take() {
            Some(w) => Ok(w),
            None => Ok(self.h.index.writer()?),
        }
    }

    fn handle(&mut self, m: Msg) {
        let r = match m {
            Msg::Wake => Ok(()),
            Msg::Recheck => {
                self.absent.clear();
                Ok(())
            }
            Msg::Reindex(Some(id)) => self.state.remove(&id),
            Msg::Reindex(None) => self.state.clear(),
        };
        if let Err(e) = r {
            tracing::warn!("indexer: reindex: {e}");
        }
    }

    fn pause_reason(&self) -> Option<String> {
        if !self.settings.index_enabled {
            return Some("disabled".into());
        }
        if on_low_battery() {
            return Some("battery".into());
        }
        None
    }

    fn round(&mut self, store: &Store, rx: &Receiver<Msg>) -> Result<()> {
        self.settings = twake_core::settings::Settings::load(store)?;
        let limit = self.settings.index_limit_bytes;
        let done = self.state.all()?;
        let mut known = store.file_inos()?;
        let mut local = self.cfg.contents.candidates(store)?;
        if !self.settings.index_exclude.is_empty() {
            // Excluded folders: their files are neither indexed nor kept (dropped as unknown).
            let ex = store.file_ids_under(&self.settings.index_exclude)?;
            known.retain(|id, _| !ex.contains(id));
            local.retain(|l| !ex.contains(&l.id));
        }
        let mut p = plan(local, &known, &done, now(), self.cfg.reindex_delay);
        self.keep_present(&mut p.index);
        let index = self.h.index.clone();
        if !p.drop.is_empty() {
            let mut w = self.take_writer()?;
            for id in &p.drop {
                index.delete(&w, id);
            }
            w.commit()?;
            self.writer = Some(w);
            index.reload()?;
            for id in &p.drop {
                self.state.remove(id)?;
            }
        }
        let size = ContentIndex::size_on_disk(&self.cfg.paths.tantivy());
        {
            let mut st = self.h.status.lock().unwrap();
            st.queued = p.index.len() as u64;
            st.paused = self.pause_reason();
            st.size_bytes = size;
            st.documents = index.num_docs();
            st.last_round_at = Some(now());
            st.limit_bytes = limit;
        }
        if size > limit {
            self.trim(store, size)?;
        }
        if p.index.is_empty() || self.pause_reason().is_some() {
            return Ok(());
        }
        let mut w = self.take_writer()?;
        let mut pending = 0usize;
        let mut last_commit = Instant::now();
        let total = p.index.len();
        let mut size = size;
        // The outcomes are written with the index commits (one transaction per batch).
        self.state.begin()?;
        for (k, lc) in p.index.into_iter().enumerate() {
            if self.h.stop.load(Ordering::Relaxed) || self.pause_reason().is_some() {
                break;
            }
            // A reindex request or a wake does not interrupt the batch; a stop does (above).
            if let Ok(m) = rx.try_recv() {
                self.handle(m);
            }
            if size > limit {
                self.h.status.lock().unwrap().paused = Some("limit".into());
                break;
            }
            self.h.status.lock().unwrap().current = Some(lc.id.clone());
            self.index_one(&index, &w, &lc)?;
            pending += 1;
            {
                let mut st = self.h.status.lock().unwrap();
                st.queued = (total - k - 1) as u64;
                st.current = None;
            }
            if pending >= COMMIT_DOCS || last_commit.elapsed() > COMMIT_EVERY {
                // Index committed and visible to the searches before the outcomes say so.
                w.commit()?;
                index.reload()?;
                self.state.commit()?;
                self.state.begin()?;
                size = ContentIndex::size_on_disk(&self.cfg.paths.tantivy());
                pending = 0;
                last_commit = Instant::now();
                self.h.status.lock().unwrap().documents = index.num_docs();
            }
        }
        w.commit()?;
        self.writer = Some(w);
        index.reload()?;
        self.state.commit()?;
        let mut st = self.h.status.lock().unwrap();
        st.documents = index.num_docs();
        st.size_bytes = ContentIndex::size_on_disk(&self.cfg.paths.tantivy());
        Ok(())
    }

    /// Keeps the contents readable now. Nothing is recorded for an absent one (indexed once it
    /// is downloaded); it is checked again after [`ABSENT_RECHECK`], or at once if it changes.
    fn keep_present(&mut self, list: &mut Vec<LocalContent>) {
        let t = Instant::now();
        self.absent
            .retain(|_, at| t.duration_since(*at) < ABSENT_RECHECK);
        let contents = self.cfg.contents.clone();
        let absent = &mut self.absent;
        list.retain(|lc| {
            let key = (lc.id.clone(), lc.md5.clone());
            if absent.contains_key(&key) {
                return false;
            }
            let here = contents.present(lc);
            if !here {
                absent.insert(key, t);
            }
            here
        });
    }

    /// Extracts and indexes one content (in the batch of `w`), records the outcome.
    fn index_one(
        &mut self,
        index: &ContentIndex,
        w: &tantivy::IndexWriter,
        lc: &LocalContent,
    ) -> Result<()> {
        let prev_attempts = self
            .state
            .get(&lc.id)?
            .filter(|e| e.md5 == lc.md5)
            .map_or(0, |e| e.attempts);
        let mut entry = Entry {
            md5: lc.md5.clone(),
            outcome: Outcome::Failed,
            attempts: prev_attempts + 1,
            at: now(),
            text_len: 0,
            error: Some(INTERRUPTED.into()),
        };
        let format = format_of(&lc.name, lc.mime.as_deref());
        let limits = &self.cfg.sandbox.limits;
        match format {
            None => {
                entry.outcome = Outcome::Empty;
                entry.error = None;
                index.delete(w, &lc.id);
            }
            // An empty file has no text (its extraction would fail: no zip, no PDF header).
            Some(_) if lc.size == 0 => {
                entry.outcome = Outcome::Empty;
                entry.error = None;
                index.delete(w, &lc.id);
            }
            Some(_) if lc.size > limits.max_input => {
                entry.outcome = Outcome::TooBig;
                entry.error = None;
                index.delete(w, &lc.id);
            }
            Some(f) => {
                let Some(path) = self.cfg.contents.locate(lc) else {
                    let key = (lc.id.clone(), lc.md5.clone());
                    self.absent.insert(key, Instant::now());
                    return Ok(());
                };
                // Written before the extraction (in the batch): a crash of the service during
                // it is seen at the next start (attempts counted) once the batch was committed;
                // the extraction runs in a child process anyway, which a bad file only kills.
                self.state.set(&lc.id, &entry)?;
                match self.extract(&path, f) {
                    Ok(e) if e.text.trim().is_empty() => {
                        entry.outcome = Outcome::Empty;
                        entry.error = None;
                        index.delete(w, &lc.id);
                    }
                    Ok(e) => {
                        index.put(w, &lc.id, &e.text)?;
                        entry.outcome = Outcome::Indexed;
                        entry.text_len = e.text.len() as u64;
                        entry.error = e.truncated.then(|| "truncated".to_owned());
                    }
                    // Nothing known about the file: the round stops (its batch is rolled
                    // back, the error shows in `search.status`), retried at the next one.
                    Err(ExtractError::Sandbox(msg)) => {
                        return Err(crate::Error::Other(format!("sandbox: {msg}")));
                    }
                    Err(ExtractError::File(msg)) => {
                        tracing::info!(id = %lc.id, name = %lc.name, "indexer: extraction failed: {msg}");
                        entry.outcome = Outcome::Failed;
                        entry.attempts = MAX_ATTEMPTS;
                        entry.error = Some(msg);
                        index.delete(w, &lc.id);
                    }
                }
            }
        }
        entry.at = now();
        self.state.set(&lc.id, &entry)
    }

    /// Plain text is only decoded (bounded read, no parser): read here, which avoids a process
    /// per file for the most common small files; every other format goes through the sandbox.
    fn extract(
        &self,
        path: &Path,
        f: Format,
    ) -> std::result::Result<crate::extract::Extracted, ExtractError> {
        if f == Format::Text {
            return crate::extract::extract(path, f, &self.cfg.sandbox.limits)
                .map_err(ExtractError::File);
        }
        self.cfg.sandbox.extract(path, f)
    }

    /// Over the size limit: drops the oldest documents whose content is no longer on the device
    /// (P14), down to 90 % of the limit.
    fn trim(&mut self, store: &Store, size: u64) -> Result<()> {
        let contents = self.cfg.contents.clone();
        let local: std::collections::HashSet<String> = contents
            .candidates(store)?
            .into_iter()
            .filter(|l| contents.present(l))
            .map(|l| l.id)
            .collect();
        let target = self.settings.index_limit_bytes / 10 * 9;
        let index = self.h.index.clone();
        let mut w = self.take_writer()?;
        let mut dropped = Vec::new();
        let candidates: Vec<String> = self
            .state
            .indexed_oldest_first()?
            .into_iter()
            .filter(|id| !local.contains(id))
            .collect();
        // Estimate: the index shrinks in proportion to the documents dropped (after merges).
        let docs = index.num_docs().max(1);
        let per_doc = size / docs;
        let mut est = size;
        for id in candidates {
            if est <= target {
                break;
            }
            index.delete(&w, &id);
            dropped.push(id);
            est = est.saturating_sub(per_doc);
        }
        if dropped.is_empty() {
            self.writer = Some(w);
            return Ok(());
        }
        w.commit()?;
        w.garbage_collect_files().wait().ok();
        self.writer = Some(w);
        index.reload()?;
        for id in &dropped {
            self.state.remove(id)?;
        }
        tracing::info!(
            dropped = dropped.len(),
            "indexer: over the size limit, evicted contents dropped"
        );
        Ok(())
    }
}

/// On battery below 20 % (Linux: `/sys/class/power_supply`), or once macOS warns that the battery is low; never on a
/// desktop.
pub fn on_low_battery() -> bool {
    #[cfg(target_os = "linux")]
    {
        let Ok(rd) = std::fs::read_dir("/sys/class/power_supply") else {
            return false;
        };
        for e in rd.flatten() {
            let p = e.path();
            let read = |f: &str| std::fs::read_to_string(p.join(f)).unwrap_or_default();
            if read("type").trim() != "Battery" {
                continue;
            }
            let discharging = read("status").trim() == "Discharging";
            let cap: u32 = read("capacity").trim().parse().unwrap_or(100);
            if discharging && cap < 20 {
                return true;
            }
        }
        false
    }
    #[cfg(target_os = "macos")]
    {
        #[link(name = "IOKit", kind = "framework")]
        unsafe extern "C" {
            /// 1: no warning; 2: early; 3: final (`IOKit/ps/IOPowerSources.h`).
            safe fn IOPSGetBatteryWarningLevel() -> libc::c_int;
        }
        IOPSGetBatteryWarningLevel() > 1
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lc(id: &str, md5: &str, size: u64) -> LocalContent {
        LocalContent {
            id: id.into(),
            ino: 0,
            md5: md5.into(),
            path: format!("/c/{id}"),
            name: format!("{id}.txt"),
            mime: None,
            size,
        }
    }

    fn done(md5: &str, outcome: Outcome, at: f64, error: Option<&str>, attempts: i64) -> Entry {
        Entry {
            md5: md5.into(),
            outcome,
            attempts,
            at,
            text_len: 0,
            error: error.map(str::to_owned),
        }
    }

    #[test]
    fn plan_indexes_new_and_changed_contents_and_drops_gone_files() {
        let known: HashMap<String, u64> = [("a", 1), ("b", 2), ("c", 3), ("e", 5)]
            .iter()
            .map(|(k, v)| (k.to_string(), *v))
            .collect();
        let done: HashMap<String, Entry> = [
            ("a", done("m1", Outcome::Indexed, 0.0, None, 1)), // same content: nothing
            ("b", done("old", Outcome::Indexed, 0.0, None, 1)), // changed: again
            ("e", done("m5", Outcome::Indexed, 0.0, None, 1)), // evicted (not local): kept
            ("gone", done("x", Outcome::Indexed, 0.0, None, 1)), // deleted: dropped
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
        let p = plan(
            vec![lc("a", "m1", 10), lc("b", "m2", 30), lc("c", "m3", 20)],
            &known,
            &done,
            1000.0,
            REINDEX_DELAY,
        );
        let ids: Vec<&str> = p.index.iter().map(|l| l.id.as_str()).collect();
        assert_eq!(ids, ["c", "b"]); // smallest first
        assert_eq!(p.drop, ["gone"]);
        assert_eq!(p.held, 0);
    }

    #[test]
    fn plan_holds_a_file_that_changes_all_the_time_and_skips_failures() {
        let known: HashMap<String, u64> = [("a", 1), ("f", 2), ("i", 3)]
            .iter()
            .map(|(k, v)| (k.to_string(), *v))
            .collect();
        let done: HashMap<String, Entry> = [
            ("a", done("m1", Outcome::Indexed, 990.0, None, 1)),
            (
                "f",
                done("m2", Outcome::Failed, 0.0, Some("pdf: bad"), MAX_ATTEMPTS),
            ),
            ("i", done("m3", Outcome::Failed, 0.0, Some(INTERRUPTED), 1)),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
        let p = plan(
            vec![lc("a", "m1b", 1), lc("f", "m2", 1), lc("i", "m3", 1)],
            &known,
            &done,
            1000.0,
            REINDEX_DELAY,
        );
        assert_eq!(p.held, 1); // "a" changed 10 s after its indexing
        let ids: Vec<&str> = p.index.iter().map(|l| l.id.as_str()).collect();
        assert_eq!(ids, ["i"]); // interrupted once: retried; failed: set aside
    }
}
