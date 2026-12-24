//! Automatic eviction of the content cache (same settings as `twake-sync`:
//! `cache_limit_bytes`, `min_free_bytes`, `evict_after_days`).
//!
//! On Windows the content cache is the hydrated placeholders themselves: evicting a content is
//! dehydrating its file (it stays visible, "online only"). The engine knows which files are
//! hydrated and when they were last used ([`Hydrated`]): the provider records each hydration
//! (FETCH_DATA) and each close of a placeholder opened for reading or writing
//! (NOTIFY_FILE_CLOSE_COMPLETION: the "last opened" of the Linux cache); the full scans add the
//! hydrated files found on disk (startup, every 30 min) and drop those found dehydrated
//! (Explorer's "Free up space", Storage Sense). The map is saved in `vfs.db` (table
//! `hydrated`) so that the order survives a restart.
//!
//! [`Engine::evict_cache`](super::engine::Engine) runs at most every [`EVICT_EVERY`]: least
//! recently used first, it dehydrates files while the total is over the limit or the free
//! space under the threshold, and those not used for `evict_after_days`. Never evicted: pinned
//! files ("Always keep on this device", or `pin` by the app), files with a local change not sent
//! yet, documents kept fresh or under an edit lock of the office editor, files open (the
//! dehydration needs an exclusive handle: retried at the next pass).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

/// The eviction pass runs at most this often (and after a full scan).
pub const EVICT_EVERY: Duration = Duration::from_secs(60);

/// One hydrated file: size and last use (Unix seconds).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Use {
    pub size: u64,
    pub at: i64,
}

/// Hydrated files by `ino`, shared by the provider callbacks and the engine.
#[derive(Default)]
pub struct Hydrated {
    map: Mutex<HashMap<u64, Use>>,
    dirty: std::sync::atomic::AtomicBool,
}

impl Hydrated {
    /// `ino` was hydrated or used now (`size`: its size, 0 when unknown: kept as it was).
    pub fn touch(&self, ino: u64, size: u64, at: i64) {
        let mut m = self.map.lock().unwrap();
        let e = m.entry(ino).or_insert(Use { size, at });
        if size > 0 {
            e.size = size;
        }
        e.at = e.at.max(at);
        self.dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    /// Used now, only if already known as hydrated (a close of a placeholder that was not
    /// hydrated does not make it one).
    pub fn used(&self, ino: u64, at: i64) {
        if let Some(e) = self.map.lock().unwrap().get_mut(&ino) {
            e.at = e.at.max(at);
            self.dirty.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    }

    /// Found hydrated by a scan: added if unknown (last use = `at`), size refreshed.
    pub fn seen(&self, ino: u64, size: u64, at: i64) {
        let mut m = self.map.lock().unwrap();
        match m.get_mut(&ino) {
            Some(e) if e.size == size => {}
            Some(e) => e.size = size,
            None => {
                m.insert(ino, Use { size, at });
            }
        }
        self.dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn remove(&self, ino: u64) {
        if self.map.lock().unwrap().remove(&ino).is_some() {
            self.dirty.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    }

    /// Least recently used first.
    pub fn by_age(&self) -> Vec<(u64, Use)> {
        let mut v: Vec<(u64, Use)> = self
            .map
            .lock()
            .unwrap()
            .iter()
            .map(|(k, u)| (*k, *u))
            .collect();
        v.sort_by_key(|(ino, u)| (u.at, *ino));
        v
    }

    /// (bytes, files) hydrated.
    pub fn totals(&self) -> (u64, u64) {
        let m = self.map.lock().unwrap();
        (m.values().map(|u| u.size).sum(), m.len() as u64)
    }

    pub fn last_use(&self, ino: u64) -> Option<i64> {
        self.map.lock().unwrap().get(&ino).map(|u| u.at)
    }

    pub fn load(&self, rows: Vec<(u64, Use)>) {
        let mut m = self.map.lock().unwrap();
        m.extend(rows);
    }

    /// The map if it changed since the last call (to save it).
    pub fn take_changes(&self) -> Option<Vec<(u64, Use)>> {
        if !self.dirty.swap(false, std::sync::atomic::Ordering::Relaxed) {
            return None;
        }
        Some(
            self.map
                .lock()
                .unwrap()
                .iter()
                .map(|(k, u)| (*k, *u))
                .collect(),
        )
    }
}
