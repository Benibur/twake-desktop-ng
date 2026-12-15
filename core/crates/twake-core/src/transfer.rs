//! Transfers in progress (uploads and downloads), for the `transfer` field of the service
//! status: number of items, bytes done / total, estimated time left.
//!
//! One process-wide registry ([`transfers`]): transfers start from FUSE threads, the engine
//! and the JSON-RPC server, which would otherwise all need a handle.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Upload,
    Download,
}

struct Entry {
    dir: Direction,
    total: u64,
    done: u64,
    /// Inode of the item (upload progress per op in `ops.list`).
    ino: Option<u64>,
}

/// Registry of the running transfers.
#[derive(Default)]
pub struct Transfers {
    running: Mutex<HashMap<u64, Entry>>,
    next: AtomicU64,
    /// (instant, bytes) samples of the cumulated progress, for the rate.
    rate: Mutex<Option<(Instant, u64, f64)>>,
    cumulated: AtomicU64,
}

/// A running transfer: progress with [`Transfer::advance`]; removed when dropped.
pub struct Transfer<'a> {
    reg: &'a Transfers,
    key: u64,
    dir: Direction,
}

impl Transfer<'_> {
    pub fn advance(&self, bytes: u64) {
        throttle(self.dir, bytes);
        if let Some(e) = self.reg.running.lock().unwrap().get_mut(&self.key) {
            e.done += bytes;
        }
        self.reg.cumulated.fetch_add(bytes, Ordering::Relaxed);
    }
}

impl Drop for Transfer<'_> {
    fn drop(&mut self) {
        self.reg.running.lock().unwrap().remove(&self.key);
    }
}

impl Transfers {
    pub fn start(&self, dir: Direction, total: u64) -> Transfer<'_> {
        self.start_for(dir, total, None)
    }

    /// Like [`Transfers::start`], for item `ino` (see [`Transfers::progress_of`]).
    pub fn start_for(&self, dir: Direction, total: u64, ino: Option<u64>) -> Transfer<'_> {
        let key = self.next.fetch_add(1, Ordering::Relaxed);
        self.running.lock().unwrap().insert(
            key,
            Entry {
                dir,
                total,
                done: 0,
                ino,
            },
        );
        Transfer {
            reg: self,
            key,
            dir,
        }
    }

    /// `(done, total)` bytes of the running transfer of item `ino`, if any.
    pub fn progress_of(&self, ino: u64) -> Option<(u64, u64)> {
        self.running
            .lock()
            .unwrap()
            .values()
            .find(|e| e.ino == Some(ino))
            .map(|e| (e.done, e.total))
    }

    /// Smoothed transfer rate (bytes/s), updated at most every 0.5 s.
    fn rate(&self) -> f64 {
        let now = Instant::now();
        let total = self.cumulated.load(Ordering::Relaxed);
        let mut r = self.rate.lock().unwrap();
        match *r {
            None => {
                *r = Some((now, total, 0.0));
                0.0
            }
            Some((t, b, rate)) => {
                let dt = now.duration_since(t).as_secs_f64();
                if dt < 0.5 {
                    return rate;
                }
                let inst = (total - b) as f64 / dt;
                let rate = if rate == 0.0 {
                    inst
                } else {
                    0.7 * rate + 0.3 * inst
                };
                *r = Some((now, total, rate));
                rate
            }
        }
    }

    /// `{items, uploads, downloads, done_bytes, total_bytes, eta_s?}`, None when idle.
    pub fn snapshot(&self) -> Option<serde_json::Value> {
        let rate = self.rate();
        let run = self.running.lock().unwrap();
        if run.is_empty() {
            return None;
        }
        let (mut done, mut total, mut up) = (0u64, 0u64, 0usize);
        for e in run.values() {
            done += e.done;
            total += e.total.max(e.done);
            if e.dir == Direction::Upload {
                up += 1;
            }
        }
        let mut v = serde_json::json!({
            "items": run.len(), "uploads": up, "downloads": run.len() - up,
            "done_bytes": done, "total_bytes": total,
        });
        if rate > 1.0 && total > done {
            v["eta_s"] = serde_json::json!(((total - done) as f64 / rate).ceil());
        }
        Some(v)
    }
}

/// The process-wide registry.
pub fn transfers() -> &'static Transfers {
    static T: OnceLock<Transfers> = OnceLock::new();
    T.get_or_init(Transfers::default)
}

/// Bandwidth limits in bytes per second (0 = unlimited), set from the service settings
/// (`upload_limit_bps`, `download_limit_bps`). Shared by every transfer of the process.
static UPLOAD_LIMIT: AtomicU64 = AtomicU64::new(0);
static DOWNLOAD_LIMIT: AtomicU64 = AtomicU64::new(0);

pub fn set_limits(upload_bps: u64, download_bps: u64) {
    UPLOAD_LIMIT.store(upload_bps, Ordering::Relaxed);
    DOWNLOAD_LIMIT.store(download_bps, Ordering::Relaxed);
}

/// Token bucket per direction (one second of burst): sleeps so that the bytes moved in
/// that direction, all transfers together, stay under the limit.
pub fn throttle(dir: Direction, bytes: u64) {
    static BUCKETS: OnceLock<[Mutex<(Instant, f64)>; 2]> = OnceLock::new();
    let limit = match dir {
        Direction::Upload => UPLOAD_LIMIT.load(Ordering::Relaxed),
        Direction::Download => DOWNLOAD_LIMIT.load(Ordering::Relaxed),
    };
    if limit == 0 {
        return;
    }
    let buckets = BUCKETS.get_or_init(|| {
        [
            Mutex::new((Instant::now(), 0.0)),
            Mutex::new((Instant::now(), 0.0)),
        ]
    });
    let wait = {
        let mut b = buckets[dir as usize].lock().unwrap();
        let now = Instant::now();
        let rate = limit as f64;
        // Refill (capped at one second of burst), then take.
        b.1 = (b.1 + now.duration_since(b.0).as_secs_f64() * rate).min(rate);
        b.0 = now;
        b.1 -= bytes as f64;
        if b.1 < 0.0 { -b.1 / rate } else { 0.0 }
    };
    if wait > 0.0 {
        std::thread::sleep(std::time::Duration::from_secs_f64(wait.min(5.0)));
    }
}

/// Reader counting the bytes read into a [`Transfer`] (streamed uploads).
pub struct CountingReader<R> {
    pub inner: R,
    pub transfer: Transfer<'static>,
}

impl<R: std::io::Read> std::io::Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.transfer.advance(n as u64);
        Ok(n)
    }
}

/// Writer counting the bytes written into a [`Transfer`].
pub struct Counting<'a, W> {
    pub inner: W,
    pub transfer: &'a Transfer<'a>,
}

impl<W: std::io::Write> std::io::Write for Counting<'_, W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.transfer.advance(n as u64);
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn throttle_limits_the_rate() {
        set_limits(0, 2_000_000);
        let t = Instant::now();
        // 1 MB at 2 MB/s (the bucket starts empty): about 0.5 s.
        for _ in 0..10 {
            throttle(Direction::Download, 100_000);
        }
        let el = t.elapsed().as_secs_f64();
        set_limits(0, 0);
        assert!(el > 0.3 && el < 1.2, "{el}");
        let r = Transfers::default();
        let a = r.start_for(Direction::Upload, 10, Some(7));
        a.advance(4);
        assert_eq!(r.progress_of(7), Some((4, 10)));
    }

    #[test]
    fn snapshot_follows_transfers() {
        let reg = Transfers::default();
        assert!(reg.snapshot().is_none());
        let a = reg.start(Direction::Download, 100);
        let b = reg.start(Direction::Upload, 50);
        a.advance(40);
        let s = reg.snapshot().unwrap();
        assert_eq!(s["items"], 2);
        assert_eq!(s["uploads"], 1);
        assert_eq!(s["done_bytes"], 40);
        assert_eq!(s["total_bytes"], 150);
        drop(a);
        b.advance(50);
        assert_eq!(reg.snapshot().unwrap()["items"], 1);
        drop(b);
        assert!(reg.snapshot().is_none());
    }
}
