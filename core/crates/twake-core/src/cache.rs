//! Content on the device.
//!
//! - **Cache** (`<cache_dir>/<id>/<rev>`): server contents, downloaded to a temp file, checked
//!   against the server md5, then renamed into place (never a half-written file). Evicted
//!   least recently used first when over the size limit (setting `cache_limit_bytes`, 10 GB by
//!   default), except the contents of pinned items.
//! - **Pending folder** (`<data_dir>/pending/`, managed by the callers): local edits not yet
//!   uploaded (work files of open handles, queued uploads, conflict copies). Never evicted;
//!   a file moves into the cache once uploaded ([`ContentCache::promote`]).

use crate::api::Client;
use crate::store::{CacheEntry, Node, Store};
use crate::{Error, Result};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::BufWriter;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Attempts of a download, the first one included (see [`ContentCache::download`]).
const DOWNLOAD_ATTEMPTS: u32 = 3;

pub struct ContentCache {
    dir: PathBuf,
    counter: AtomicU64,
    /// One lock per server id: concurrent readers of the same file wait for a single download.
    inflight: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

/// Removes the downloads a dead process left in `tmp` (killed in the middle: they were never
/// cleaned, BUG-EDGE-10). Temp files are named `<id>.<pid>.<n>`: a file of a live process
/// (another command of the same user, this process) is kept. Without a way to ask whether a
/// process lives (not Unix), only files older than a day go.
fn sweep_abandoned(tmp: &Path) {
    let Ok(entries) = fs::read_dir(tmp) else {
        return;
    };
    let me = std::process::id();
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let pid = name.rsplit('.').nth(1).and_then(|p| p.parse::<u32>().ok());
        let abandoned = match pid {
            Some(p) if p == me => false,
            Some(p) => !process_alive(p, &e),
            None => false,
        };
        if abandoned && fs::remove_file(e.path()).is_ok() {
            tracing::info!(file = %name, "abandoned download removed from the cache");
        }
    }
}

#[cfg(unix)]
fn process_alive(pid: u32, _e: &fs::DirEntry) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    if pid <= 0 {
        return true; // never a process group
    }
    // SAFETY: signal 0 only checks that the process exists.
    let alive = unsafe { libc::kill(pid, 0) } == 0;
    alive || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(unix))]
fn process_alive(_pid: u32, e: &fs::DirEntry) -> bool {
    let age = e
        .metadata()
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok());
    !age.is_some_and(|a| a > std::time::Duration::from_secs(24 * 3600))
}

impl ContentCache {
    pub fn new(dir: &Path) -> Result<Self> {
        fs::create_dir_all(dir.join("tmp"))?;
        sweep_abandoned(&dir.join("tmp"));
        Ok(Self {
            dir: dir.to_owned(),
            counter: AtomicU64::new(0),
            inflight: Mutex::new(HashMap::new()),
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Lock serializing downloads of `id`.
    pub fn lock_for(&self, id: &str) -> Arc<Mutex<()>> {
        self.inflight
            .lock()
            .unwrap()
            .entry(id.to_owned())
            .or_default()
            .clone()
    }

    fn final_path(&self, id: &str, rev: &str) -> PathBuf {
        self.dir.join(id).join(sanitize(rev))
    }

    /// Downloads the current **remote** content of `node` into the cache and returns the
    /// entry to record in the store. Fails with `Error::Integrity` if the md5 does not match.
    /// A transient server error (5xx, 429) or an answer cut in the middle is retried twice
    /// after a short wait (BUG-EDGE-9); a server out of reach is not (offline: at once).
    pub fn download(&self, client: &Client, node: &Node) -> Result<CacheEntry> {
        if node.is_dir() {
            return Err(Error::Other(format!("{} is a directory", node.id)));
        }
        let mut attempt = 1;
        loop {
            match self.download_once(client, node) {
                Err(e)
                    if attempt < DOWNLOAD_ATTEMPTS
                        && (e.is_unavailable() || matches!(e, Error::Interrupted(_))) =>
                {
                    let wait = match e.retry_after() {
                        Some(s) => Duration::from_secs(s.min(2)),
                        None => Duration::from_millis(300 * u64::from(attempt)),
                    };
                    tracing::info!(id = %node.id, attempt, "download failed, retried: {e}");
                    std::thread::sleep(wait);
                    attempt += 1;
                }
                r => return r,
            }
        }
    }

    fn download_once(&self, client: &Client, node: &Node) -> Result<CacheEntry> {
        let n = self.counter.fetch_add(1, Ordering::Relaxed);
        let tmp = self
            .dir
            .join("tmp")
            .join(format!("{}.{}.{}", node.id, std::process::id(), n));
        let transfer =
            crate::transfer::transfers().start(crate::transfer::Direction::Download, node.size);
        let result = (|| {
            let f = File::create(&tmp)?;
            let out = crate::transfer::Counting {
                inner: BufWriter::new(f),
                transfer: &transfer,
            };
            let d = client.download(crate::drive_of(&node.feed), &node.id, out)?;
            if let Some(expected) = &node.remote.md5
                && &d.md5 != expected
            {
                return Err(Error::Integrity {
                    expected: expected.clone(),
                    actual: d.md5,
                });
            }
            Ok(d)
        })();
        let d = match result {
            Ok(d) => d,
            Err(e) => {
                let _ = fs::remove_file(&tmp);
                return Err(e);
            }
        };
        let final_path = self.final_path(&node.id, &node.rev);
        fs::create_dir_all(final_path.parent().unwrap())?;
        fs::rename(&tmp, &final_path)?;
        Ok(CacheEntry {
            id: node.id.clone(),
            rev: node.rev.clone(),
            md5: d.md5,
            size: d.size,
            path: final_path.to_string_lossy().into_owned(),
        })
    }

    /// Moves an uploaded pending file into the cache (it is now the server content of
    /// `id`/`rev`). Falls back to a copy across filesystems.
    pub fn promote(
        &self,
        pending: &str,
        id: &str,
        rev: &str,
        md5: &str,
        size: u64,
    ) -> Result<CacheEntry> {
        let final_path = self.final_path(id, rev);
        fs::create_dir_all(final_path.parent().unwrap())?;
        if fs::rename(pending, &final_path).is_err() {
            fs::copy(pending, &final_path)?;
            fs::remove_file(pending)?;
        }
        Ok(CacheEntry {
            id: id.to_owned(),
            rev: rev.to_owned(),
            md5: md5.to_owned(),
            size,
            path: final_path.to_string_lossy().into_owned(),
        })
    }

    /// Evicts least recently used contents until the cache fits in `limit` bytes. Pinned
    /// contents are never evicted (nor pending ones: they are not in the cache).
    /// Returns (files evicted, bytes freed).
    /// Every eviction rule of the settings: size limit, free space threshold on the
    /// cache's file system, age (not opened for `evict_after_days`). Pinned contents are
    /// never evicted; pending local contents are not in the cache.
    pub fn evict_policy(&self, store: &Store, s: &crate::settings::Settings) -> Result<(u64, u64)> {
        let (mut files, mut bytes) = self.evict(store, s.cache_limit_bytes)?;
        if s.min_free_bytes > 0
            && let Some(free) = crate::settings::free_bytes(&self.dir)
            && free < s.min_free_bytes
        {
            let (used, _) = store.cache_usage()?;
            let target = used.saturating_sub(s.min_free_bytes - free);
            tracing::warn!(
                free,
                min = s.min_free_bytes,
                "low disk space: evicting cached contents"
            );
            let (f, b) = self.evict(store, target)?;
            files += f;
            bytes += b;
        }
        if s.evict_after_days > 0 {
            let cutoff = crate::store::now() - (s.evict_after_days * 86_400) as i64;
            loop {
                let batch = store.cache_eviction_candidates_before(cutoff, 64)?;
                if batch.is_empty() {
                    break;
                }
                for e in batch {
                    self.remove_entry(store, &e)?;
                    files += 1;
                    bytes += e.size;
                }
            }
        }
        Ok((files, bytes))
    }

    fn remove_entry(&self, store: &Store, e: &crate::store::CacheEntry) -> Result<()> {
        if Path::new(&e.path).starts_with(&self.dir) {
            let _ = fs::remove_file(&e.path);
            let _ = fs::remove_dir(Path::new(&e.path).parent().unwrap_or(&self.dir));
        }
        store.cache_remove(&e.id)?;
        Ok(())
    }

    pub fn evict(&self, store: &Store, limit: u64) -> Result<(u64, u64)> {
        let (mut used, _) = store.cache_usage()?;
        let (mut files, mut freed) = (0, 0);
        while used > limit {
            let batch = store.cache_eviction_candidates(64)?;
            if batch.is_empty() {
                break; // everything left is pinned
            }
            for e in batch {
                if used <= limit {
                    break;
                }
                // Only files inside the cache directory are ever deleted.
                if Path::new(&e.path).starts_with(&self.dir) {
                    let _ = fs::remove_file(&e.path);
                    let _ = fs::remove_dir(Path::new(&e.path).parent().unwrap_or(&self.dir));
                }
                store.cache_remove(&e.id)?;
                used = used.saturating_sub(e.size);
                freed += e.size;
                files += 1;
            }
        }
        if files > 0 {
            tracing::info!(
                files,
                freed,
                limit,
                "cache: evicted least recently used contents"
            );
        }
        Ok((files, freed))
    }
}

fn sanitize(rev: &str) -> String {
    rev.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Credentials;
    use crate::sync::testserver;
    use crate::util::md5_base64;

    fn node(s: &mut Store, md5: &str) -> Node {
        crate::store::tests::initial(s);
        let mut n = s.node_by_id("f1").unwrap().unwrap();
        n.remote.md5 = Some(md5.into());
        n
    }

    #[test]
    fn download_checks_md5() {
        let (base, _) = testserver::start(Arc::new(|req| {
            assert_eq!(req.target, "/files/download/f1");
            (200, b"abc".to_vec())
        }));
        let c = Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap();
        let dir = std::env::temp_dir().join(format!("twake-cache-test-{}", std::process::id()));
        let cache = ContentCache::new(&dir).unwrap();
        let mut s = Store::open_in_memory().unwrap();

        let e = cache
            .download(&c, &node(&mut s, &md5_base64(b"abc")))
            .unwrap();
        assert_eq!(fs::read(&e.path).unwrap(), b"abc");
        assert!(std::path::Path::new(&e.path).ends_with("f1/1-f"));

        let err = cache.download(&c, &node(&mut s, "bad")).unwrap_err();
        assert!(matches!(err, Error::Integrity { .. }), "{err:?}");
        // No leftover temp file.
        assert_eq!(fs::read_dir(dir.join("tmp")).unwrap().count(), 0);
        fs::remove_dir_all(dir).ok();
    }

    fn test_client(base: String) -> Client {
        Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap()
    }

    fn test_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("twake-cache-{tag}-{}", std::process::id()));
        fs::remove_dir_all(&d).ok();
        d
    }

    /// BUG-EDGE-9 (EDGE-ER-04): a transient server error on a download is retried; one that
    /// lasts ends in the server error after three attempts.
    #[test]
    fn transient_server_error_on_a_download_is_retried() {
        use std::sync::atomic::AtomicUsize;
        let hits = Arc::new(AtomicUsize::new(0));
        let h = hits.clone();
        let (base, log) = testserver::start(Arc::new(move |_| {
            if h.fetch_add(1, Ordering::SeqCst) == 0 {
                (503, b"{}".to_vec())
            } else {
                (200, b"abc".to_vec())
            }
        }));
        let dir = test_dir("retry");
        let cache = ContentCache::new(&dir).unwrap();
        let mut s = Store::open_in_memory().unwrap();
        let e = cache
            .download(&test_client(base), &node(&mut s, &md5_base64(b"abc")))
            .unwrap();
        assert_eq!(fs::read(&e.path).unwrap(), b"abc");
        assert_eq!(log.lock().unwrap().len(), 2);

        let (base, log) = testserver::start(Arc::new(|_| (502, b"{}".to_vec())));
        let err = cache
            .download(&test_client(base), &node(&mut s, &md5_base64(b"abc")))
            .unwrap_err();
        assert!(err.is_unavailable(), "{err:?}");
        assert_eq!(log.lock().unwrap().len(), 3, "three attempts");
        assert_eq!(fs::read_dir(dir.join("tmp")).unwrap().count(), 0);
        fs::remove_dir_all(dir).ok();
    }

    /// BUG-EDGE-9 (EDGE-ER-04): an answer cut in the middle (announced length not reached) is
    /// retried, and is not taken for "offline"; the partial content is never kept.
    #[test]
    fn cut_answer_is_retried_and_not_offline() {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for (i, stream) in listener.incoming().enumerate() {
                let mut stream = stream.unwrap();
                let mut r = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                while r.read_line(&mut line).is_ok() && line != "\r\n" && !line.is_empty() {
                    line.clear();
                }
                let reply: &[u8] = if i == 0 {
                    b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nab"
                } else {
                    b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc"
                };
                let _ = stream.write_all(reply);
            }
        });
        let dir = test_dir("cut");
        let cache = ContentCache::new(&dir).unwrap();
        let mut s = Store::open_in_memory().unwrap();
        let c = test_client(base);
        let e = cache
            .download(&c, &node(&mut s, &md5_base64(b"abc")))
            .unwrap();
        assert_eq!(fs::read(&e.path).unwrap(), b"abc");
        assert_eq!(fs::read_dir(dir.join("tmp")).unwrap().count(), 0);
        fs::remove_dir_all(dir).ok();
    }

    /// A server out of reach is not retried: the reader gets "offline" at once.
    #[test]
    fn unreachable_server_is_not_retried() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port(); // bound then freed: nothing listens there
        let dir = test_dir("unreach");
        let cache = ContentCache::new(&dir).unwrap();
        let mut s = Store::open_in_memory().unwrap();
        let t0 = std::time::Instant::now();
        let err = cache
            .download(
                &test_client(format!("http://127.0.0.1:{port}")),
                &node(&mut s, "x"),
            )
            .unwrap_err();
        assert!(err.is_network(), "{err:?}");
        assert!(
            t0.elapsed() < Duration::from_millis(250),
            "no wait before failing"
        );
        fs::remove_dir_all(dir).ok();
    }

    /// BUG-EDGE-10 (EDGE-CR-04): the downloads of a killed process are removed at the next
    /// start; those of a live process (this one) are kept.
    #[test]
    fn downloads_left_by_a_dead_process_are_removed() {
        let dir = test_dir("sweep");
        fs::create_dir_all(dir.join("tmp")).unwrap();
        let dead = dir.join("tmp").join("f1.9999999.0"); // above any pid_max
        let mine = dir.join("tmp").join(format!("f2.{}.0", std::process::id()));
        let odd = dir.join("tmp").join("notes");
        for p in [&dead, &mine, &odd] {
            fs::write(p, b"partial").unwrap();
        }
        ContentCache::new(&dir).unwrap();
        assert!(!dead.exists() && mine.exists() && odd.exists());
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn promote_and_evict_lru_but_not_pinned() {
        let dir = std::env::temp_dir().join(format!("twake-evict-test-{}", std::process::id()));
        let cache = ContentCache::new(&dir.join("cache")).unwrap();
        let mut s = Store::open_in_memory().unwrap();
        crate::store::tests::initial(&mut s);
        fs::create_dir_all(dir.join("pending")).unwrap();
        let put = |id: &str, age: i64| {
            let p = dir.join("pending").join(id);
            fs::write(&p, vec![0u8; 100]).unwrap();
            let e = cache
                .promote(p.to_str().unwrap(), id, "1-x", "m", 100)
                .unwrap();
            assert!(!p.exists() && Path::new(&e.path).exists());
            s.cache_put(&e).unwrap();
            s.conn
                .execute(
                    "UPDATE cache SET last_access = ?2 WHERE id = ?1",
                    rusqlite::params![id, age],
                )
                .unwrap();
            e.path
        };
        let p_old = put("f1", 1); // f1 is in Docs (pinned below)
        let p_mid = put("x2", 2);
        let p_new = put("x3", 3);
        let d1 = s.node_by_id("d1").unwrap().unwrap();
        s.set_pinned(d1.ino, true).unwrap();
        // Limit 250: one of x2/x3 must go (the oldest, x2); f1 is pinned and stays.
        assert_eq!(cache.evict(&s, 250).unwrap(), (1, 100));
        assert!(
            Path::new(&p_old).exists() && !Path::new(&p_mid).exists() && Path::new(&p_new).exists()
        );
        // Limit 0: everything evictable goes, the pinned content stays.
        assert_eq!(cache.evict(&s, 0).unwrap(), (1, 100));
        assert!(Path::new(&p_old).exists());
        fs::remove_dir_all(dir).ok();
    }
}
