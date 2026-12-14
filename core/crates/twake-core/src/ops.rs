//! Executor of the offline queue (`ops` table): sends local changes to the server.
//!
//! Kinds: `upload` (POST new / PUT new version), `mkdir` (POST Type=directory), `move`
//! (PATCH name + dir_id), `trash` (DELETE /files/:id = Twake trash). All updates carry
//! `If-Match: <base rev>`.
//!
//! Uploads use `Content-MD5` (the server checks integrity) and, for updates,
//! `If-Match: <base rev>`: a 412 means the file changed on the server meanwhile, the op
//! is then parked as 'conflict' with its content kept (conflict copies come later).
//! A network error stops the run and leaves the op pending: it is replayed later.

use crate::api::Client;
use crate::store::{CacheEntry, Op, Store, TMP_ID_PREFIX};
use crate::util::md5_base64;
use crate::{Error, Result};

#[derive(Debug, Default, Clone, Copy, serde::Serialize)]
pub struct RunStats {
    pub done: u64,
    pub conflicts: u64,
    pub failed: u64,
    pub deferred: u64,
}

/// What happened to one op.
enum Outcome {
    Done,
    Deferred,
    Conflict,
    Failed,
}

/// Runs every pending op once, in order. Returns `Err(Network)` as soon as the server is
/// unreachable (remaining ops stay pending).
///
/// Order matters and is the queue order: a directory created locally is created on the
/// server before the items queued inside it (their parent id is rewritten on adoption).
pub fn run_pending(client: &Client, store: &mut Store) -> Result<RunStats> {
    let mut stats = RunStats::default();
    for op in store.ops(true)? {
        let outcome = match op.kind.as_str() {
            "upload" => run_upload(client, store, &op),
            "mkdir" => run_mkdir(client, store, &op),
            "move" => run_move(client, store, &op),
            "trash" => run_trash(client, store, &op),
            other => {
                store.op_error(op.id, "failed", &format!("unknown op kind {other}"))?;
                Ok(Outcome::Failed)
            }
        };
        match outcome {
            Ok(Outcome::Done) => stats.done += 1,
            Ok(Outcome::Deferred) => stats.deferred += 1,
            Ok(Outcome::Conflict) => stats.conflicts += 1,
            Ok(Outcome::Failed) => stats.failed += 1,
            Err(e) if e.is_network() => {
                store.op_error(op.id, "pending", &e.to_string())?;
                return Err(e);
            }
            Err(e) => {
                tracing::error!(op = op.id, kind = %op.kind, "op failed: {e}");
                store.op_error(op.id, "failed", &e.to_string())?;
                stats.failed += 1;
            }
        }
    }
    Ok(stats)
}

fn run_upload(client: &Client, store: &mut Store, op: &Op) -> Result<Outcome> {
    let Some(node) = store.node_by_ino(op.ino)? else {
        store.op_done(op.id)?; // item gone (deleted remotely): nothing to send
        return Ok(Outcome::Done);
    };
    let data = match std::fs::read(&op.path) {
        Ok(d) => d,
        Err(e) => {
            // Replaced by a newer save in the meantime: the merged op is retried next run.
            store.op_error(op.id, "pending", &format!("reading {}: {e}", op.path))?;
            return Ok(Outcome::Deferred);
        }
    };
    let md5 = md5_base64(&data);
    if md5 != op.md5 {
        store.op_error(op.id, "pending", "content changed since queued")?;
        return Ok(Outcome::Deferred);
    }
    let parent = node.parent_id.clone().unwrap_or_default();
    if parent.starts_with(TMP_ID_PREFIX) {
        return Ok(Outcome::Deferred); // parent not created on the server yet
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
                return Ok(Outcome::Failed);
            }
            store.adopt_remote(op.ino, &doc)?;
            let old = store.cache_put(&CacheEntry {
                id: doc.id.clone(),
                rev: doc.rev.clone(),
                md5,
                size,
                path: op.path.clone(),
            })?;
            if let Some(old) = old {
                let _ = std::fs::remove_file(old);
            }
            store.op_done(op.id)?;
            tracing::info!(id = %doc.id, rev = %doc.rev, name = %node.name, bytes = size, "uploaded");
            Ok(Outcome::Done)
        }
        Err(Error::Http { status: 412, body }) => {
            tracing::warn!(name = %node.name, "conflict: changed on the server since rev {:?}", op.base_rev);
            store.op_error(op.id, "conflict", &format!("412: {body}"))?;
            Ok(Outcome::Conflict)
        }
        Err(Error::Http { status: 409, body }) => {
            tracing::warn!(name = %node.name, "conflict: name already taken on the server");
            store.op_error(op.id, "conflict", &format!("409: {body}"))?;
            Ok(Outcome::Conflict)
        }
        Err(e) => Err(e),
    }
}

fn run_mkdir(client: &Client, store: &mut Store, op: &Op) -> Result<Outcome> {
    let Some(node) = store.node_by_ino(op.ino)? else {
        store.op_done(op.id)?;
        return Ok(Outcome::Done);
    };
    if !node.id.starts_with(TMP_ID_PREFIX) {
        store.op_done(op.id)?; // already created
        return Ok(Outcome::Done);
    }
    let parent = node.parent_id.clone().unwrap_or_default();
    if parent.starts_with(TMP_ID_PREFIX) {
        return Ok(Outcome::Deferred);
    }
    match client.mkdir(&parent, &node.name) {
        Ok(resp) => {
            let doc = resp.into_doc()?;
            store.adopt_remote(op.ino, &doc)?;
            store.op_done(op.id)?;
            tracing::info!(id = %doc.id, name = %node.name, "directory created");
            Ok(Outcome::Done)
        }
        Err(Error::Http { status: 409, body }) => {
            tracing::warn!(name = %node.name, "conflict: directory name already taken on the server");
            store.op_error(op.id, "conflict", &format!("409: {body}"))?;
            Ok(Outcome::Conflict)
        }
        Err(e) => Err(e),
    }
}

fn run_move(client: &Client, store: &mut Store, op: &Op) -> Result<Outcome> {
    let Some(node) = store.node_by_ino(op.ino)? else {
        store.op_done(op.id)?;
        return Ok(Outcome::Done);
    };
    if node.id.starts_with(TMP_ID_PREFIX) {
        store.op_done(op.id)?; // its creation carries the name
        return Ok(Outcome::Done);
    }
    let parent = node.parent_id.clone().unwrap_or_default();
    if parent.starts_with(TMP_ID_PREFIX) {
        return Ok(Outcome::Deferred);
    }
    let base = op.base_rev.clone().unwrap_or_else(|| node.rev.clone());
    match client.rename_move(&node.id, &base, &node.name, &parent) {
        Ok(resp) => {
            let doc = resp.into_doc()?;
            store.adopt_remote(op.ino, &doc)?;
            store.op_done(op.id)?;
            tracing::info!(id = %doc.id, name = %node.name, "renamed/moved");
            Ok(Outcome::Done)
        }
        Err(Error::NotFound(_)) => {
            // Gone on the server (or its new parent is): the next pull reconciles.
            tracing::warn!(name = %node.name, "move: item or destination not found on the server");
            store.op_error(op.id, "failed", "404")?;
            Ok(Outcome::Failed)
        }
        Err(Error::Http {
            status: s @ (409 | 412),
            body,
        }) => {
            tracing::warn!(name = %node.name, "conflict on rename/move ({s})");
            store.op_error(op.id, "conflict", &format!("{s}: {body}"))?;
            Ok(Outcome::Conflict)
        }
        Err(e) => Err(e),
    }
}

fn run_trash(client: &Client, store: &mut Store, op: &Op) -> Result<Outcome> {
    // Either a node trashed locally, or a server id with no row left (rename-over source).
    let node = store.node_by_ino(op.ino)?;
    let (id, label) = match (&op.remote_id, &node) {
        (Some(rid), _) => (rid.clone(), rid.clone()),
        (None, Some(n)) => (n.id.clone(), n.name.clone()),
        (None, None) => {
            store.op_done(op.id)?;
            return Ok(Outcome::Done);
        }
    };
    if id.starts_with(TMP_ID_PREFIX) {
        store.op_done(op.id)?;
        return Ok(Outcome::Done);
    }
    let base = op
        .base_rev
        .clone()
        .or_else(|| node.as_ref().map(|n| n.rev.clone()))
        .unwrap_or_default();
    match client.trash(&id, &base) {
        Ok(resp) => {
            let doc = resp.into_doc()?;
            if op.remote_id.is_none() {
                store.adopt_trashed(op.ino, &doc)?;
            }
            store.op_done(op.id)?;
            tracing::info!(id = %id, name = %label, "moved to the Twake trash");
            Ok(Outcome::Done)
        }
        Err(Error::NotFound(_)) => {
            store.op_done(op.id)?; // already gone on the server
            Ok(Outcome::Done)
        }
        Err(Error::Http { status: 412, .. }) => {
            // Changed on the server since: the server version wins, nothing is lost; the
            // local deletion is cancelled and the next pull brings the new version.
            tracing::warn!(name = %label, "not trashed: changed on the server meanwhile, kept");
            if op.remote_id.is_none() {
                store.untrash_local(op.ino)?;
            }
            store.op_done(op.id)?;
            Ok(Outcome::Conflict)
        }
        Err(e) => Err(e),
    }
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
