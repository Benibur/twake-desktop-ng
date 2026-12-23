//! Replicas of the doctypes read by the Twake applications, for their offline use (stream
//! « apps-hors-ligne », ADR 033, `docs/specs/applications-hors-ligne.md`).
//!
//! A replica is a [`mirror`] of a doctype read through the data API changes feed: the winning
//! revision of every document, whole, with its `_rev` (the revision an offline write will
//! start from, step 3). The application windows declare the doctypes their applications
//! really read online (`replica.track`, ADR 033 Q4: not the whole `permissions` list of the
//! manifest); the engine refreshes the tracked doctypes in its cycles; the windows read them
//! back offline (`replica.docs`) and answer the `/data` requests from them.
//!
//! Kept out: `io.cozy.files` (the sync service is the only source for files) and
//! `io.cozy.sharings` (its own mirror, through a listing route). A doctype the stack does not
//! let the data API read (reserved) ends `forbidden`; one never written on the server ends
//! `missing` (the stack answers 404, so must the local answers).

use crate::api::Client;
use crate::mirror::{self, MirrorDiff, MirrorSpec, MirrorState};
use crate::store::{Store, now_f};
use crate::{Error, Result};
use rusqlite::params;
use serde_json::Value;

/// Bound of a replica (documents). Generous on purpose (ADR 033 Q4: a well-equipped laptop):
/// it only guards against an extreme doctype, a replica over it is no longer refreshed nor
/// served (`too_large`; the windows fall back to their kept copies).
pub const MAX_DOCS: u64 = 1_000_000;

/// Doctypes never replicated here.
const EXCLUDED: &[&str] = &["io.cozy.files", mirror::SHARINGS];

/// Records that `app` reads `doctype` (a window saw it online). Returns true when the doctype
/// was not tracked yet.
pub fn track(store: &mut Store, doctype: &str, app: &str) -> Result<bool> {
    mirror::check_doctype(doctype)?;
    if EXCLUDED.contains(&doctype) {
        return Err(Error::Other(format!("{doctype} is not replicated")));
    }
    store.transaction(|tx| {
        let apps: Option<String> = tx
            .query_row(
                "SELECT apps FROM replicas WHERE doctype = ?1",
                params![doctype],
                |r| r.get(0),
            )
            .ok();
        let mut list: Vec<String> = apps
            .as_deref()
            .and_then(|a| serde_json::from_str(a).ok())
            .unwrap_or_default();
        let new = apps.is_none();
        if !app.is_empty() && !list.iter().any(|a| a == app) {
            list.push(app.to_owned());
            list.sort();
        }
        tx.execute(
            "INSERT INTO replicas (doctype, apps, added_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT (doctype) DO UPDATE SET apps = excluded.apps",
            params![doctype, serde_json::to_string(&list)?, now_f()],
        )?;
        Ok(new)
    })
}

/// Tracked doctypes, with the applications that read them.
pub fn tracked(store: &Store) -> Result<Vec<(String, Vec<String>)>> {
    let mut st = store
        .conn
        .prepare("SELECT doctype, apps FROM replicas ORDER BY doctype")?;
    let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut out = Vec::new();
    for row in rows {
        let (d, a) = row?;
        out.push((d, serde_json::from_str(&a).unwrap_or_default()));
    }
    Ok(out)
}

pub fn is_tracked(store: &Store, doctype: &str) -> Result<bool> {
    Ok(store
        .conn
        .query_row(
            "SELECT 1 FROM replicas WHERE doctype = ?1",
            params![doctype],
            |_| Ok(()),
        )
        .is_ok())
}

/// Refreshes every tracked doctype (one changes feed request each when nothing changed). A
/// network or authentication error stops at once (the caller is offline); any other error
/// is recorded in the replica's state and the others go on.
pub fn refresh_all(client: &Client, store: &mut Store) -> Result<Vec<(String, MirrorDiff)>> {
    let mut out = Vec::new();
    for (doctype, _) in tracked(store)? {
        if let Some(st) = mirror::state(store, &doctype)?
            && st.docs >= MAX_DOCS
        {
            if st.status != "too_large" {
                tracing::warn!(%doctype, docs = st.docs, "replica over its bound: no longer refreshed");
                store.transaction(|tx| {
                    mirror::set_state_tx(tx, &doctype, None, "too_large", None)
                })?;
            }
            continue;
        }
        let spec = MirrorSpec::changes(&doctype, None)?;
        match spec.refresh(client, store) {
            Ok(d) => {
                if d.changed() {
                    tracing::info!(%doctype, upserted = d.upserted.len(), deleted = d.deleted.len(), status = %d.status, "replica updated");
                }
                out.push((doctype, d));
            }
            Err(e) if e.is_network() || e.is_auth() => return Err(e),
            Err(e) => tracing::warn!(%doctype, "replica: refresh failed: {e}"),
        }
    }
    Ok(out)
}

/// State of a replica: its mirror state, `untracked`, or `never` (tracked, not read yet).
pub fn state(store: &Store, doctype: &str) -> Result<MirrorState> {
    let tracked = is_tracked(store, doctype)?;
    if tracked && let Some(s) = mirror::state(store, doctype)? {
        return Ok(s);
    }
    let status = if tracked { "never" } else { "untracked" };
    Ok(MirrorState {
        doctype: doctype.into(),
        seq: String::new(),
        synced_at: None,
        status: status.into(),
        error: None,
        docs: 0,
    })
}

/// `replica.docs`: the state of the replica and, when it can be served (`ok`, or an error
/// after a successful read), its documents.
pub fn docs_value(store: &Store, doctype: &str) -> Result<Value> {
    mirror::check_doctype(doctype)?;
    let st = state(store, doctype)?;
    let servable = st.status == "ok" || (st.status == "error" && st.synced_at.is_some());
    let docs = if servable {
        mirror::docs(store, doctype)?
    } else {
        Vec::new()
    };
    Ok(serde_json::json!({
        "doctype": doctype, "status": st.status, "seq": st.seq, "synced_at": st.synced_at,
        "docs": docs,
    }))
}

/// `replica.list`: every tracked doctype with its state and applications.
pub fn list_value(store: &Store) -> Result<Value> {
    let mut out = Vec::new();
    for (doctype, apps) in tracked(store)? {
        let st = state(store, &doctype)?;
        out.push(serde_json::json!({
            "doctype": doctype, "apps": apps, "status": st.status, "docs": st.docs,
            "synced_at": st.synced_at, "error": st.error,
        }));
    }
    Ok(Value::Array(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Credentials;
    use crate::sync::testserver;
    use serde_json::json;
    use std::sync::Arc;

    fn client(base: String) -> Client {
        Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap()
    }

    #[test]
    fn tracks_and_refuses_files_and_sharings() {
        let mut s = Store::open_in_memory().unwrap();
        assert!(track(&mut s, "io.cozy.contacts", "contacts").unwrap());
        assert!(!track(&mut s, "io.cozy.contacts", "notes").unwrap());
        assert!(!track(&mut s, "io.cozy.contacts", "contacts").unwrap());
        assert_eq!(
            tracked(&s).unwrap(),
            vec![(
                "io.cozy.contacts".to_owned(),
                vec!["contacts".to_owned(), "notes".to_owned()]
            )]
        );
        assert!(track(&mut s, "io.cozy.files", "photos").is_err());
        assert!(track(&mut s, "io.cozy.sharings", "drive").is_err());
        assert!(track(&mut s, "io.cozy.x/../y", "x").is_err());
        assert_eq!(state(&s, "io.cozy.contacts").unwrap().status, "never");
        assert_eq!(state(&s, "io.cozy.other").unwrap().status, "untracked");
    }

    #[test]
    fn refresh_serves_existing_and_marks_missing_doctypes() {
        let (base, log) = testserver::start(Arc::new(|req: &testserver::Request| {
            if req.target.starts_with("/data/io.cozy.contacts.groups/") {
                return (
                    404,
                    br#"{"error":"not_found","reason":"Database does not exist."}"#.to_vec(),
                );
            }
            let body = if req.target.ends_with("since=0") {
                json!({"results": [
                    {"id": "_design/x", "seq": "1-x", "changes": []},
                    {"id": "c1", "seq": "2-x", "doc": {"_id": "c1", "_rev": "3-a", "fullname": "Ann"}}],
                    "last_seq": "2-x", "pending": 0})
            } else {
                json!({"results": [], "last_seq": "2-x", "pending": 0})
            };
            (200, body.to_string().into_bytes())
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        // Not tracked: never read, nothing served.
        assert_eq!(
            docs_value(&s, "io.cozy.contacts").unwrap()["status"],
            "untracked"
        );
        track(&mut s, "io.cozy.contacts", "contacts").unwrap();
        track(&mut s, "io.cozy.contacts.groups", "contacts").unwrap();
        let r = refresh_all(&c, &mut s).unwrap();
        assert_eq!(r.len(), 2);
        let v = docs_value(&s, "io.cozy.contacts").unwrap();
        assert_eq!(v["status"], "ok");
        assert_eq!(
            v["docs"],
            json!([{"_id": "c1", "_rev": "3-a", "fullname": "Ann"}])
        );
        let g = docs_value(&s, "io.cozy.contacts.groups").unwrap();
        assert_eq!(
            (g["status"].as_str(), g["docs"].as_array().unwrap().len()),
            (Some("missing"), 0)
        );
        assert!(g["synced_at"].is_number());
        // Second refresh: incremental, from the stored position.
        refresh_all(&c, &mut s).unwrap();
        let log = log.lock().unwrap();
        assert!(log.iter().any(|r| {
            r.ends_with("io.cozy.contacts/_changes?include_docs=true&limit=1000&since=2-x")
        }));
        let l = list_value(&s).unwrap();
        assert_eq!(l[0]["doctype"], "io.cozy.contacts");
        assert_eq!(
            (l[0]["docs"].as_u64(), l[0]["apps"][0].as_str()),
            (Some(1), Some("contacts"))
        );
    }
}
