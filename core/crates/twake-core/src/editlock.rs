//! Edit locks of the office editor (ADR 016), shared by the Linux (`twake-sync`) and Windows
//! (`twake-vfs`) services: while a file is open in the LOCAL editor, server changes to it are
//! held back (`Store::set_edit_locked` / `Store::release_held`), so the file is never replaced
//! under the editor. A lock is a lease renewed by the editor (`edit.begin` again), dropped by
//! `edit.end`, at the end of the lease, or when the RPC connection that took it closes (editor
//! stopped or crashed).

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Default and maximum lease of an edit lock: the editor renews it (every lease / 3) while
/// the document is open; a crashed editor loses it at the end of the lease, or at once when
/// its RPC connection closes.
pub const EDIT_LEASE_S: f64 = 60.0;
pub const EDIT_LEASE_MAX_S: f64 = 600.0;

#[derive(Debug, Clone)]
pub struct EditLock {
    pub expires: Instant,
    /// RPC connection that holds it (released when the connection closes).
    pub conn: u64,
    /// Unix seconds.
    pub since: f64,
    pub until: f64,
}

/// Edit locks by server id.
#[derive(Debug, Default)]
pub struct EditLocks {
    m: Mutex<HashMap<String, EditLock>>,
}

impl EditLocks {
    /// Takes or renews the lock of `id` for `lease_s` seconds (clamped to 1 s ..
    /// [`EDIT_LEASE_MAX_S`]), on behalf of RPC connection `conn`.
    pub fn lock(&self, id: &str, conn: u64, lease_s: f64) -> EditLock {
        let lease = lease_s.clamp(1.0, EDIT_LEASE_MAX_S);
        let now = crate::util::now_s();
        let mut m = self.m.lock().unwrap();
        let since = m.get(id).map(|l| l.since).unwrap_or(now);
        let l = EditLock {
            expires: Instant::now() + Duration::from_secs_f64(lease),
            conn,
            since,
            until: now + lease,
        };
        m.insert(id.to_owned(), l.clone());
        l
    }

    /// Releases the lock of `id`; true if there was one.
    pub fn unlock(&self, id: &str) -> bool {
        self.m.lock().unwrap().remove(id).is_some()
    }

    /// The RPC connection `conn` closed: its locks go with it. Returns how many.
    pub fn unlock_conn(&self, conn: u64) -> usize {
        let mut m = self.m.lock().unwrap();
        let before = m.len();
        m.retain(|_, l| l.conn != conn);
        before - m.len()
    }

    /// Current lock of `id`, if not expired.
    pub fn get(&self, id: &str) -> Option<EditLock> {
        let m = self.m.lock().unwrap();
        m.get(id).filter(|l| l.expires > Instant::now()).cloned()
    }

    /// Ids under a valid lock (expired leases are dropped), and the time left before the
    /// next expiry (the engine wakes up then to apply what was held).
    pub fn locked(&self) -> (HashSet<String>, Option<Duration>) {
        let now = Instant::now();
        let mut m = self.m.lock().unwrap();
        m.retain(|id, l| {
            let alive = l.expires > now;
            if !alive {
                tracing::info!(id, "edit lock expired (lease not renewed)");
            }
            alive
        });
        let next = m.values().map(|l| l.expires - now).min();
        (m.keys().cloned().collect(), next)
    }

    pub fn len(&self) -> usize {
        self.m.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lease_renewal_connection_and_expiry() {
        let l = EditLocks::default();
        let a = l.lock("f1", 1, 60.0);
        assert!(l.get("f1").is_some());
        // Renewal keeps `since`.
        let b = l.lock("f1", 1, 60.0);
        assert_eq!(a.since, b.since);
        assert!(b.until >= a.until);
        l.lock("f2", 2, 60.0);
        assert_eq!(l.unlock_conn(1), 1);
        assert!(l.get("f1").is_none());
        assert_eq!(l.locked().0, HashSet::from(["f2".to_owned()]));
        assert!(l.unlock("f2"));
        assert!(!l.unlock("f2"));
        // Lease clamped to 1 s minimum; an expired lease is dropped by `locked`.
        l.lock("f3", 3, 0.0);
        assert!(l.locked().1.is_some_and(|d| d <= Duration::from_secs(1)));
        std::thread::sleep(Duration::from_millis(1050));
        assert!(l.get("f3").is_none());
        assert!(l.locked().0.is_empty());
        assert!(l.is_empty());
    }
}
