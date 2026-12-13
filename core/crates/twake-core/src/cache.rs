//! On-demand content cache: `<cache_dir>/<id>/<rev>`, written to a temp file, checked
//! against the server md5, then renamed into place (never a half-written file).

use crate::api::Client;
use crate::store::{CacheEntry, Node};
use crate::{Error, Result};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::BufWriter;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub struct ContentCache {
    dir: PathBuf,
    counter: AtomicU64,
    /// One lock per server id: concurrent readers of the same file wait for a single download.
    inflight: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl ContentCache {
    pub fn new(dir: &Path) -> Result<Self> {
        fs::create_dir_all(dir.join("tmp"))?;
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

    /// Downloads the current content of `node` into the cache and returns the entry to
    /// record in the store. Fails with `Error::Integrity` if the md5 does not match.
    pub fn download(&self, client: &Client, node: &Node) -> Result<CacheEntry> {
        if node.is_dir() {
            return Err(Error::Other(format!("{} is a directory", node.id)));
        }
        let n = self.counter.fetch_add(1, Ordering::Relaxed);
        let tmp = self
            .dir
            .join("tmp")
            .join(format!("{}.{}.{}", node.id, std::process::id(), n));
        let result = (|| {
            let f = File::create(&tmp)?;
            let d = client.download(&node.id, BufWriter::new(f))?;
            if let Some(expected) = &node.md5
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
        let final_dir = self.dir.join(&node.id);
        fs::create_dir_all(&final_dir)?;
        let final_path = final_dir.join(sanitize(&node.rev));
        fs::rename(&tmp, &final_path)?;
        Ok(CacheEntry {
            id: node.id.clone(),
            rev: node.rev.clone(),
            md5: d.md5,
            size: d.size,
            path: final_path.to_string_lossy().into_owned(),
        })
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
    use crate::store::Kind;
    use crate::sync::testserver;
    use crate::util::md5_base64;

    fn node(md5: &str) -> Node {
        Node {
            ino: 2,
            id: "f1".into(),
            parent_id: Some(crate::ROOT_DIR_ID.into()),
            name: "a.txt".into(),
            kind: Kind::File,
            size: 3,
            md5: Some(md5.into()),
            mime: None,
            executable: false,
            rev: "1-abc".into(),
            mtime: 0,
            trashed: false,
            remote_seq: None,
            local_seq: 1,
        }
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

        let e = cache.download(&c, &node(&md5_base64(b"abc"))).unwrap();
        assert_eq!(fs::read(&e.path).unwrap(), b"abc");
        assert!(e.path.ends_with("/f1/1-abc"));

        let err = cache.download(&c, &node("bad")).unwrap_err();
        assert!(matches!(err, Error::Integrity { .. }), "{err:?}");
        // No leftover temp file.
        assert_eq!(fs::read_dir(dir.join("tmp")).unwrap().count(), 0);
        fs::remove_dir_all(dir).ok();
    }
}
