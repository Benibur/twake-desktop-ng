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
}

impl Transfer<'_> {
    pub fn advance(&self, bytes: u64) {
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
        let key = self.next.fetch_add(1, Ordering::Relaxed);
        self.running.lock().unwrap().insert(
            key,
            Entry {
                dir,
                total,
                done: 0,
            },
        );
        Transfer { reg: self, key }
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
