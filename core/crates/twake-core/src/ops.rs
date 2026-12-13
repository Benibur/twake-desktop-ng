//! Executor of the offline queue (`ops` table): sends local changes to the server.
//!
//! Uploads use `Content-MD5` (the server checks integrity) and, for updates,
//! `If-Match: <base rev>`: a 412 means the file changed on the server meanwhile, the op
//! is then parked as 'conflict' with its content kept (conflict copies come later).
//! A network error stops the run and leaves the op pending: it is replayed later.

use crate::api::Client;
use crate::store::{CacheEntry, Store, TMP_ID_PREFIX};
use crate::util::md5_base64;
use crate::{Error, Result};

#[derive(Debug, Default, Clone, Copy, serde::Serialize)]
pub struct RunStats {
    pub done: u64,
    pub conflicts: u64,
    pub failed: u64,
    pub deferred: u64,
}

/// Runs every pending op once, in order. Returns `Err(Network)` as soon as the server is
/// unreachable (remaining ops stay pending).
pub fn run_pending(client: &Client, store: &mut Store) -> Result<RunStats> {
    let mut stats = RunStats::default();
    for op in store.ops(true)? {
        let Some(node) = store.node_by_ino(op.ino)? else {
            store.op_done(op.id)?; // item gone (deleted remotely): nothing to send
            continue;
        };
        let data = match std::fs::read(&op.path) {
            Ok(d) => d,
            Err(e) => {
                // Replaced by a newer save in the meantime: the merged op is retried next run.
                store.op_error(op.id, "pending", &format!("reading {}: {e}", op.path))?;
                stats.deferred += 1;
                continue;
            }
        };
        let md5 = md5_base64(&data);
        if md5 != op.md5 {
            store.op_error(op.id, "pending", "content changed since queued")?;
            stats.deferred += 1;
            continue;
        }
        let parent = node.parent_id.clone().unwrap_or_default();
        if parent.starts_with(TMP_ID_PREFIX) {
            stats.deferred += 1; // parent not created on the server yet
            continue;
        }
        let size = data.len() as u64;
        let result = if node.id.starts_with(TMP_ID_PREFIX) {
            client.upload_new(&parent, &node.name, data, &md5)
        } else {
            let base = op.base_rev.clone().unwrap_or_else(|| node.rev.clone());
            client.upload_update(&node.id, &base, data, &md5)
        };
        match result {
            Ok(resp) => {
                let doc = resp.into_doc()?;
                if doc.md5sum.as_deref() != Some(md5.as_str()) {
                    store.op_error(op.id, "failed", "server md5 differs after upload")?;
                    stats.failed += 1;
                    continue;
                }
                store.adopt_remote(op.ino, &doc)?;
                store.cache_put(&CacheEntry {
                    id: doc.id.clone(),
                    rev: doc.rev.clone(),
                    md5,
                    size,
                    path: op.path.clone(),
                })?;
                store.op_done(op.id)?;
                tracing::info!(id = %doc.id, rev = %doc.rev, name = %node.name, bytes = size, "uploaded");
                stats.done += 1;
            }
            Err(e) if e.is_network() => {
                store.op_error(op.id, "pending", &e.to_string())?;
                return Err(e);
            }
            Err(Error::Http { status: 412, body }) => {
                tracing::warn!(name = %node.name, "conflict: changed on the server since rev {:?}", op.base_rev);
                store.op_error(op.id, "conflict", &format!("412: {body}"))?;
                stats.conflicts += 1;
            }
            Err(e) => {
                tracing::error!(name = %node.name, "upload failed: {e}");
                store.op_error(op.id, "failed", &e.to_string())?;
                stats.failed += 1;
            }
        }
    }
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Credentials;
    use crate::sync::testserver;
    use std::sync::{Arc, Mutex};

    /// (method, target, Content-MD5, If-Match, body)
    type Seen = Vec<(String, String, Option<String>, Option<String>, Vec<u8>)>;

    #[test]
    fn create_then_update_with_md5_and_if_match() {
        let seen: Arc<Mutex<Seen>> = Arc::default();
        let seen2 = seen.clone();
        let (base, _) = testserver::start(Arc::new(move |req| {
            seen2.lock().unwrap().push((
                req.method.clone(),
                req.target.clone(),
                req.header("content-md5").map(str::to_owned),
                req.header("if-match").map(str::to_owned),
                req.body.clone(),
            ));
            let md5 = req.header("content-md5").unwrap_or("").to_owned();
            if req.method == "PUT" && req.header("if-match") != Some("1-s") {
                return (412, br#"{"errors":[{"status":"412"}]}"#.to_vec());
            }
            let rev = if req.method == "POST" { "1-s" } else { "2-s" };
            let body = format!(
                r#"{{"data":{{"type":"io.cozy.files","id":"srv1","meta":{{"rev":"{rev}"}},
                  "attributes":{{"type":"file","name":"n.txt","dir_id":"io.cozy.files.root-dir","size":"{}","md5sum":"{md5}"}}}}}}"#,
                req.body.len()
            );
            (
                if req.method == "POST" { 201 } else { 200 },
                body.into_bytes(),
            )
        }));
        let c = Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap();
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        // Creation.
        let n = s.create_local_file(crate::ROOT_DIR_ID, "n.txt").unwrap();
        let p1 = dir.join("1");
        std::fs::write(&p1, b"hello").unwrap();
        s.set_local_content(n.ino, 5, &md5_base64(b"hello"))
            .unwrap();
        s.enqueue_upload(n.ino, None, p1.to_str().unwrap(), &md5_base64(b"hello"), 5)
            .unwrap();
        let st = run_pending(&c, &mut s).unwrap();
        assert_eq!(st.done, 1);
        let node = s.node_by_ino(n.ino).unwrap().unwrap();
        assert_eq!((node.id.as_str(), node.rev.as_str()), ("srv1", "1-s"));

        // Update: If-Match carries the base rev.
        let p2 = dir.join("2");
        std::fs::write(&p2, b"hello world").unwrap();
        s.set_local_content(n.ino, 11, &md5_base64(b"hello world"))
            .unwrap();
        s.enqueue_upload(
            n.ino,
            Some("1-s"),
            p2.to_str().unwrap(),
            &md5_base64(b"hello world"),
            11,
        )
        .unwrap();
        assert_eq!(run_pending(&c, &mut s).unwrap().done, 1);
        assert_eq!(s.node_by_ino(n.ino).unwrap().unwrap().rev, "2-s");

        // Stale base rev → 412 → parked as conflict, content kept.
        s.enqueue_upload(
            n.ino,
            Some("1-s-old"),
            p2.to_str().unwrap(),
            &md5_base64(b"hello world"),
            11,
        )
        .unwrap();
        assert_eq!(run_pending(&c, &mut s).unwrap().conflicts, 1);
        assert_eq!(s.ops(false).unwrap()[0].state, "conflict");
        assert!(p2.exists());

        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].0, "POST");
        assert!(
            seen[0]
                .1
                .starts_with("/files/io.cozy.files.root-dir?Type=file&Name=n.txt"),
            "{}",
            seen[0].1
        );
        assert_eq!(seen[0].2.as_deref(), Some(md5_base64(b"hello").as_str()));
        assert_eq!(seen[0].4, b"hello");
        assert_eq!(
            (seen[1].0.as_str(), seen[1].1.as_str()),
            ("PUT", "/files/srv1")
        );
        assert_eq!(seen[1].3.as_deref(), Some("1-s"));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn offline_keeps_op_pending() {
        let c = Client::new(&Credentials {
            instance: "http://127.0.0.1:1".into(),
            access_token: "t".into(),
        })
        .unwrap();
        let mut s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("twake-ops-off-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("1");
        std::fs::write(&p, b"x").unwrap();
        let n = s.create_local_file(crate::ROOT_DIR_ID, "x.txt").unwrap();
        s.enqueue_upload(n.ino, None, p.to_str().unwrap(), &md5_base64(b"x"), 1)
            .unwrap();
        assert!(run_pending(&c, &mut s).unwrap_err().is_network());
        let ops = s.ops(true).unwrap();
        assert_eq!((ops.len(), ops[0].attempts), (1, 1));
        std::fs::remove_dir_all(dir).ok();
    }
}
