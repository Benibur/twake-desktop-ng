//! Generic mirror of a server doctype in the local SQLite store (P6 b, first user:
//! `io.cozy.sharings`; later the Twake applications served from the local database,
//! `docs/todo.md`).
//!
//! A mirror is described by a [`MirrorSpec`]: the **doctype**, the **source** it is read from
//! and an optional **selector** (subset of Mango) keeping only some documents. Documents are
//! stored whole (JSON) in `mirror_docs`, keyed by `(doctype, id)` with their revision; the
//! position in the source and the last outcome are in `mirror_state`. Readers (JSON-RPC,
//! Drive window offline) query the store, never the network.
//!
//! Two sources:
//! - [`Source::Changes`]: the data API changes feed (`GET /data/:doctype/_changes?since=<seq>
//!   &include_docs=true`), incremental from the stored `seq`, like the files feed. Needs a
//!   token allowed to read the doctype, and a doctype that the stack lets the data API read.
//! - [`Source::Listing`]: JSON:API listing routes read whole and compared with the stored
//!   revisions (`meta.rev`): for the doctypes the stack keeps out of the data API.
//!   `io.cozy.sharings` is one of them (`model/permission/doctype.go`: reserved, unreadable
//!   through `/data`, so no `_changes` and no `_all_docs`); `GET /sharings/doctype/io.cozy.files`
//!   lists every sharing with its members, rules and rights (one request, a few kB).
//!
//! The realtime WebSocket is only a **trigger** (an event on the doctype → refresh now), as
//! for the files: a lost event costs one polling period, never a missed change.
//!
//! Refused by the server (403: an older token without the permission, or a reserved doctype
//! on the data API): the mirror keeps what it had, its state says `forbidden`, the caller
//! goes on with its previous behaviour.

use crate::api::Client;
use crate::store::{Store, now_f};
use crate::{Error, Result};
use rusqlite::{OptionalExtension, params};
use serde_json::Value;

/// Page size of the data API changes feed.
pub const CHANGES_PAGE: u32 = 1000;

/// Where the documents of a mirror come from.
#[derive(Debug, Clone, PartialEq)]
pub enum Source {
    /// Data API changes feed of the doctype, from the stored `seq`.
    Changes,
    /// JSON:API listing routes (paths below the instance), read whole, merged by id
    /// (`links.next` followed), diffed with the stored revisions.
    Listing(Vec<String>),
}

/// A doctype kept locally.
#[derive(Debug, Clone)]
pub struct MirrorSpec {
    pub doctype: String,
    pub source: Source,
    /// Mango subset (see [`matches`]): documents not matching are not kept (removed when
    /// they stop matching). Evaluated on the document's fields (`attributes` of a JSON:API
    /// object).
    pub selector: Option<Value>,
}

/// What a refresh did.
#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct MirrorDiff {
    /// Ids added or changed (new revision).
    pub upserted: Vec<String>,
    /// Ids removed (deleted on the server, no longer listed, or no longer matching).
    pub deleted: Vec<String>,
    pub unchanged: u64,
    /// `ok`, `missing` (no database on the server), or `forbidden` (the server refused:
    /// previous documents kept).
    pub status: String,
}

impl MirrorDiff {
    pub fn changed(&self) -> bool {
        !self.upserted.is_empty() || !self.deleted.is_empty()
    }
}

/// State of a mirror (`mirror.status`, `sharings.list`).
#[derive(Debug, Clone, serde::Serialize)]
pub struct MirrorState {
    pub doctype: String,
    /// Position in the changes feed (`Changes` source), "" otherwise.
    pub seq: String,
    /// Unix time of the last successful refresh (None: never).
    pub synced_at: Option<f64>,
    /// `ok`, `missing` (no database for the doctype on the server: 404 there), `forbidden`,
    /// `error`, `too_large` (over the bound of a replica, see `replica`), `never`.
    pub status: String,
    pub error: Option<String>,
    pub docs: u64,
}

impl MirrorSpec {
    /// The sharings of the account (owner and recipient sides, folders and drives), with
    /// their members, rules and rights: what Drive's « Partagés avec moi / par moi » views
    /// are built from.
    pub fn sharings() -> Self {
        Self {
            doctype: SHARINGS.into(),
            source: Source::Listing(vec![SHARINGS_LISTING.into()]),
            selector: None,
        }
    }

    /// A doctype read through the data API changes feed.
    pub fn changes(doctype: &str, selector: Option<Value>) -> Result<Self> {
        crate::mirror::check_doctype(doctype)?;
        if let Some(s) = &selector {
            check_selector(s)?;
        }
        Ok(Self {
            doctype: doctype.into(),
            source: Source::Changes,
            selector,
        })
    }

    /// Reads what changed since the last refresh and applies it (one transaction).
    pub fn refresh(&self, client: &Client, store: &mut Store) -> Result<MirrorDiff> {
        let r = match &self.source {
            Source::Changes => self.refresh_changes(client, store),
            Source::Listing(routes) => self.refresh_listing(client, store, routes),
        };
        match r {
            Ok(d) => Ok(d),
            Err(e @ Error::Http { status: 403, .. }) => {
                tracing::info!(doctype = %self.doctype, "mirror: refused by the server ({e}), previous documents kept");
                set_state(
                    store,
                    &self.doctype,
                    None,
                    "forbidden",
                    Some(&e.to_string()),
                )?;
                Ok(MirrorDiff {
                    status: "forbidden".into(),
                    ..Default::default()
                })
            }
            Err(e) => {
                if !e.is_network() {
                    let _ = set_state(store, &self.doctype, None, "error", Some(&e.to_string()));
                }
                Err(e)
            }
        }
    }

    fn keep(&self, fields: &Value) -> bool {
        self.selector.as_ref().is_none_or(|s| matches(fields, s))
    }

    fn refresh_listing(
        &self,
        client: &Client,
        store: &mut Store,
        routes: &[String],
    ) -> Result<MirrorDiff> {
        let mut listed: Vec<(String, String, Value)> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for route in routes {
            let mut next = Some(route.clone());
            let mut pages = 0;
            while let Some(path) = next.take() {
                let v = client.get_json(&path)?;
                for o in v["data"].as_array().cloned().unwrap_or_default() {
                    let Some(id) = o["id"].as_str().map(str::to_owned) else {
                        continue;
                    };
                    if !self.keep(&o["attributes"]) || !seen.insert(id.clone()) {
                        continue;
                    }
                    let rev = o["meta"]["rev"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| content_rev(&o));
                    listed.push((id, rev, o));
                }
                pages += 1;
                next = v["links"]["next"]
                    .as_str()
                    .filter(|n| !n.is_empty() && pages < 100)
                    .map(str::to_owned);
            }
        }
        let doctype = self.doctype.clone();
        store.transaction(|tx| {
            let mut diff = MirrorDiff {
                status: "ok".into(),
                ..Default::default()
            };
            let known: std::collections::HashMap<String, String> = {
                let mut st = tx.prepare("SELECT id, rev FROM mirror_docs WHERE doctype = ?1")?;
                st.query_map(params![doctype], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?
            };
            for (id, rev, doc) in &listed {
                if known.get(id) == Some(rev) {
                    diff.unchanged += 1;
                    continue;
                }
                upsert(tx, &doctype, id, rev, doc)?;
                diff.upserted.push(id.clone());
            }
            for id in known.keys() {
                if !seen.contains(id) {
                    tx.execute(
                        "DELETE FROM mirror_docs WHERE doctype = ?1 AND id = ?2",
                        params![doctype, id],
                    )?;
                    diff.deleted.push(id.clone());
                }
            }
            set_state_tx(tx, &doctype, Some(""), "ok", None)?;
            Ok(diff)
        })
    }

    fn refresh_changes(&self, client: &Client, store: &mut Store) -> Result<MirrorDiff> {
        let mut diff = MirrorDiff {
            status: "ok".into(),
            ..Default::default()
        };
        let mut since = state(store, &self.doctype)?
            .map(|s| s.seq)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "0".into());
        for _ in 0..10_000 {
            let path = format!(
                "/data/{}/_changes?include_docs=true&limit={CHANGES_PAGE}&since={}",
                self.doctype,
                url_encode(&since)
            );
            let v = match client.get_json(&path) {
                Ok(v) => v,
                // No database for this doctype (never written on the server): nothing to
                // mirror; `missing` lets a local reader answer 404 like the stack.
                Err(Error::NotFound(_)) => {
                    let doctype = self.doctype.clone();
                    let gone = store.transaction(|tx| {
                        let mut st = tx.prepare("SELECT id FROM mirror_docs WHERE doctype = ?1")?;
                        let ids: Vec<String> = st
                            .query_map(params![doctype], |r| r.get(0))?
                            .collect::<rusqlite::Result<_>>()?;
                        drop(st);
                        tx.execute(
                            "DELETE FROM mirror_docs WHERE doctype = ?1",
                            params![doctype],
                        )?;
                        set_state_tx(tx, &doctype, Some(""), "missing", None)?;
                        Ok(ids)
                    })?;
                    diff.deleted.extend(gone);
                    diff.status = "missing".into();
                    return Ok(diff);
                }
                Err(e) => return Err(e),
            };
            let results = v["results"].as_array().cloned().unwrap_or_default();
            let last = seq_string(&v["last_seq"]).unwrap_or_else(|| since.clone());
            let doctype = self.doctype.clone();
            let page = store.transaction(|tx| {
                let mut d = MirrorDiff::default();
                for c in &results {
                    let Some(id) = c["id"].as_str() else { continue };
                    if id.starts_with("_design/") {
                        continue;
                    }
                    let doc = &c["doc"];
                    let deleted = c["deleted"].as_bool() == Some(true)
                        || doc["_deleted"].as_bool() == Some(true);
                    if deleted || !doc.is_object() || !self.keep(doc) {
                        if tx.execute(
                            "DELETE FROM mirror_docs WHERE doctype = ?1 AND id = ?2",
                            params![doctype, id],
                        )? > 0
                        {
                            d.deleted.push(id.to_owned());
                        }
                        continue;
                    }
                    let rev = doc["_rev"].as_str().unwrap_or_default().to_owned();
                    upsert(tx, &doctype, id, &rev, doc)?;
                    d.upserted.push(id.to_owned());
                }
                set_state_tx(tx, &doctype, Some(&last), "ok", None)?;
                Ok(d)
            })?;
            diff.upserted.extend(page.upserted);
            diff.deleted.extend(page.deleted);
            let pending = v["pending"].as_u64().unwrap_or(0);
            let progressed = last != since;
            since = last;
            if pending == 0 || results.is_empty() || !progressed {
                break;
            }
        }
        Ok(diff)
    }
}

/// Doctype of the sharings.
pub const SHARINGS: &str = "io.cozy.sharings";
/// Every sharing with a rule on files (folder and file sharings, shared drives; owner and
/// recipient sides, active or not), without the list of shared documents: Drive's request.
pub const SHARINGS_LISTING: &str = "/sharings/doctype/io.cozy.files?shared_docs=false";

fn upsert(
    tx: &rusqlite::Transaction<'_>,
    doctype: &str,
    id: &str,
    rev: &str,
    doc: &Value,
) -> Result<()> {
    tx.execute(
        "INSERT INTO mirror_docs (doctype, id, rev, doc, updated_at) VALUES (?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT (doctype, id) DO UPDATE SET rev = excluded.rev, doc = excluded.doc, \
         updated_at = excluded.updated_at",
        params![doctype, id, rev, doc.to_string(), now_f()],
    )?;
    Ok(())
}

fn set_state(
    store: &mut Store,
    doctype: &str,
    seq: Option<&str>,
    status: &str,
    error: Option<&str>,
) -> Result<()> {
    store.transaction(|tx| set_state_tx(tx, doctype, seq, status, error))
}

/// Records the outcome of a refresh; `synced_at` only moves on success, `seq` only when given.
pub(crate) fn set_state_tx(
    tx: &rusqlite::Transaction<'_>,
    doctype: &str,
    seq: Option<&str>,
    status: &str,
    error: Option<&str>,
) -> Result<()> {
    let ok = status == "ok" || status == "missing";
    tx.execute(
        "INSERT INTO mirror_state (doctype, seq, synced_at, status, error) \
         VALUES (?1, coalesce(?2, ''), CASE WHEN ?3 THEN ?4 END, ?5, ?6) \
         ON CONFLICT (doctype) DO UPDATE SET seq = coalesce(?2, seq), \
         synced_at = CASE WHEN ?3 THEN ?4 ELSE synced_at END, status = ?5, error = ?6",
        params![doctype, seq, ok, now_f(), status, error],
    )?;
    Ok(())
}

/// State of the mirror of `doctype` (None: never refreshed).
pub fn state(store: &Store, doctype: &str) -> Result<Option<MirrorState>> {
    let docs: i64 = store.conn.query_row(
        "SELECT count(*) FROM mirror_docs WHERE doctype = ?1",
        params![doctype],
        |r| r.get(0),
    )?;
    Ok(store
        .conn
        .query_row(
            "SELECT seq, synced_at, status, error FROM mirror_state WHERE doctype = ?1",
            params![doctype],
            |r| {
                Ok(MirrorState {
                    doctype: doctype.into(),
                    seq: r.get(0)?,
                    synced_at: r.get(1)?,
                    status: r.get(2)?,
                    error: r.get(3)?,
                    docs: docs as u64,
                })
            },
        )
        .optional()?)
}

/// State of every mirror (`mirror.status`).
pub fn states(store: &Store) -> Result<Vec<MirrorState>> {
    let doctypes: Vec<String> = {
        let mut st = store
            .conn
            .prepare("SELECT doctype FROM mirror_state ORDER BY doctype")?;
        st.query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?
    };
    let mut out = Vec::new();
    for d in doctypes {
        if let Some(s) = state(store, &d)? {
            out.push(s);
        }
    }
    Ok(out)
}

/// Documents of `doctype` kept locally, as the source gave them (JSON:API objects for a
/// listing, CouchDB documents for a changes feed), ordered by id.
pub fn docs(store: &Store, doctype: &str) -> Result<Vec<Value>> {
    let mut st = store
        .conn
        .prepare_cached("SELECT doc FROM mirror_docs WHERE doctype = ?1 ORDER BY id")?;
    let rows = st.query_map(params![doctype], |r| r.get::<_, String>(0))?;
    let mut out = Vec::new();
    for s in rows {
        out.push(serde_json::from_str(&s?)?);
    }
    Ok(out)
}

/// One document kept locally.
pub fn doc(store: &Store, doctype: &str, id: &str) -> Result<Option<Value>> {
    let s: Option<String> = store
        .conn
        .query_row(
            "SELECT doc FROM mirror_docs WHERE doctype = ?1 AND id = ?2",
            params![doctype, id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(s.map(|s| serde_json::from_str(&s)).transpose()?)
}

/// A doctype name as the stack accepts it (lowercase letters, digits, `.` and `_`).
pub fn check_doctype(doctype: &str) -> Result<()> {
    if doctype.is_empty()
        || !doctype
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '_')
    {
        return Err(Error::Other(format!("invalid doctype {doctype:?}")));
    }
    Ok(())
}

/// Percent-encoding of a query value (feed positions are opaque strings).
fn url_encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// `last_seq` of a changes feed (CouchDB 2+: a string; 1.x: a number).
fn seq_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// Revision of a listed object without `meta.rev`: a digest of its content.
fn content_rev(o: &Value) -> String {
    use md5::{Digest, Md5};
    let d = Md5::digest(o.to_string().as_bytes());
    format!(
        "c-{}",
        d.iter().map(|b| format!("{b:02x}")).collect::<String>()
    )
}

// ------------------------------------------------------------------------- selector

/// Operators of the Mango subset understood by [`matches`].
const OPS: &[&str] = &["$eq", "$ne", "$exists", "$in", "$nin", "$gt", "$lt"];

/// Checks that a selector only uses the supported subset: field (dotted path) → value
/// (equality) or `{$eq, $ne, $exists, $in, $nin, $gt, $lt}`; `$and`, `$or` of selectors.
pub fn check_selector(sel: &Value) -> Result<()> {
    let Some(o) = sel.as_object() else {
        return Err(Error::Other("selector: object expected".into()));
    };
    for (k, v) in o {
        match k.as_str() {
            "$and" | "$or" => {
                for s in v
                    .as_array()
                    .ok_or_else(|| Error::Other(format!("selector: {k} expects an array")))?
                {
                    check_selector(s)?;
                }
            }
            op if op.starts_with('$') => {
                return Err(Error::Other(format!("selector: unsupported {op}")));
            }
            _ => {
                if let Some(ops) = v.as_object() {
                    for op in ops.keys() {
                        if !OPS.contains(&op.as_str()) {
                            return Err(Error::Other(format!("selector: unsupported {op}")));
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

/// Value at a dotted path.
fn field<'a>(doc: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(doc, |v, k| v.get(k))
}

fn cmp(a: &Value, b: &Value) -> Option<std::cmp::Ordering> {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64()?.partial_cmp(&y.as_f64()?),
        (Value::String(x), Value::String(y)) => Some(x.cmp(y)),
        _ => None,
    }
}

/// Whether `doc` matches the selector (subset of Mango, see [`check_selector`]).
pub fn matches(doc: &Value, sel: &Value) -> bool {
    let Some(o) = sel.as_object() else {
        return false;
    };
    o.iter().all(|(k, cond)| match k.as_str() {
        "$and" => cond
            .as_array()
            .is_some_and(|a| a.iter().all(|s| matches(doc, s))),
        "$or" => cond
            .as_array()
            .is_some_and(|a| a.iter().any(|s| matches(doc, s))),
        _ => {
            let v = field(doc, k);
            match cond.as_object() {
                Some(ops) => ops.iter().all(|(op, x)| match op.as_str() {
                    "$eq" => v == Some(x),
                    "$ne" => v != Some(x),
                    "$exists" => v.is_some() == x.as_bool().unwrap_or(true),
                    "$in" => v.is_some_and(|v| x.as_array().is_some_and(|a| a.contains(v))),
                    "$nin" => !v.is_some_and(|v| x.as_array().is_some_and(|a| a.contains(v))),
                    "$gt" => v.and_then(|v| cmp(v, x)) == Some(std::cmp::Ordering::Greater),
                    "$lt" => v.and_then(|v| cmp(v, x)) == Some(std::cmp::Ordering::Less),
                    _ => false,
                }),
                None => v == Some(cond),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Credentials;
    use crate::sync::testserver;
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    fn client(base: String) -> Client {
        Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap()
    }

    fn sharing(id: &str, rev: &str, owner: bool, ro: bool) -> Value {
        json!({"type": "io.cozy.sharings", "id": id, "meta": {"rev": rev},
            "links": {"self": format!("/sharings/{id}")},
            "attributes": {"description": format!("S {id}"), "owner": owner, "active": true,
                "members": [{"status": "owner", "instance": "https://alice.example"},
                    {"status": "ready", "instance": "https://bob.example", "read_only": ro}],
                "rules": [{"doctype": "io.cozy.files", "values": [format!("dir-{id}")],
                    "update": "sync", "add": "sync", "remove": "sync"}]}})
    }

    #[test]
    fn listing_is_diffed_by_revision() {
        let data = Arc::new(Mutex::new(vec![
            sharing("s1", "1-a", true, false),
            sharing("s2", "1-b", false, false),
        ]));
        let d = data.clone();
        let (base, log) = testserver::start(Arc::new(move |req: &testserver::Request| {
            assert_eq!(req.target, SHARINGS_LISTING);
            (
                200,
                json!({"data": *d.lock().unwrap()}).to_string().into_bytes(),
            )
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        let spec = MirrorSpec::sharings();
        assert!(state(&s, SHARINGS).unwrap().is_none());
        let r = spec.refresh(&c, &mut s).unwrap();
        assert_eq!(
            (r.upserted.len(), r.deleted.len(), r.status.as_str()),
            (2, 0, "ok")
        );
        assert_eq!(docs(&s, SHARINGS).unwrap().len(), 2);
        // Nothing changed: nothing written.
        let r = spec.refresh(&c, &mut s).unwrap();
        assert_eq!((r.upserted.len(), r.unchanged), (0, 2));
        // s2 turned read-only (new revision), s1 gone, s3 new.
        *data.lock().unwrap() = vec![
            sharing("s2", "2-b", false, true),
            sharing("s3", "1-c", false, false),
        ];
        let r = spec.refresh(&c, &mut s).unwrap();
        let mut up = r.upserted.clone();
        up.sort();
        assert_eq!(up, vec!["s2", "s3"]);
        assert_eq!(r.deleted, vec!["s1"]);
        let s2 = doc(&s, SHARINGS, "s2").unwrap().unwrap();
        assert_eq!(s2["attributes"]["members"][1]["read_only"], json!(true));
        assert_eq!(s2["meta"]["rev"], json!("2-b"));
        // The SQL view gives the useful columns.
        let (owner, root, members): (bool, String, String) = s
            .conn
            .query_row(
                "SELECT owner, root_id, members FROM sharings WHERE sharing_id = 's3'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(!owner);
        assert_eq!(root, "dir-s3");
        assert!(members.contains("bob.example"));
        let st = state(&s, SHARINGS).unwrap().unwrap();
        assert_eq!((st.status.as_str(), st.docs), ("ok", 2));
        assert!(st.synced_at.is_some());
        assert_eq!(log.lock().unwrap().len(), 3);
    }

    #[test]
    fn refused_listing_keeps_the_documents() {
        let refuse = Arc::new(Mutex::new(false));
        let r2 = refuse.clone();
        let (base, _) = testserver::start(Arc::new(move |_req: &testserver::Request| {
            if *r2.lock().unwrap() {
                (403, br#"{"errors":[{"status":"403"}]}"#.to_vec())
            } else {
                (
                    200,
                    json!({"data": [sharing("s1", "1-a", true, false)]})
                        .to_string()
                        .into_bytes(),
                )
            }
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        let spec = MirrorSpec::sharings();
        spec.refresh(&c, &mut s).unwrap();
        let at = state(&s, SHARINGS).unwrap().unwrap().synced_at;
        *refuse.lock().unwrap() = true;
        let r = spec.refresh(&c, &mut s).unwrap();
        assert_eq!(r.status, "forbidden");
        let st = state(&s, SHARINGS).unwrap().unwrap();
        assert_eq!(
            (st.status.as_str(), st.docs, st.synced_at),
            ("forbidden", 1, at)
        );
        assert!(st.error.is_some());
    }

    #[test]
    fn changes_feed_is_incremental_and_filtered() {
        // Fake data API changes feed of io.cozy.contacts, two pages then one change.
        let calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let cl = calls.clone();
        let (base, _) = testserver::start(Arc::new(move |req: &testserver::Request| {
            cl.lock().unwrap().push(req.target.clone());
            let since = req.target.split("since=").nth(1).unwrap_or("").to_owned();
            let body = match since.as_str() {
                "0" => json!({"results": [
                        {"id": "_design/x", "seq": "1-x", "changes": []},
                        {"id": "c1", "seq": "2-x", "doc": {"_id": "c1", "_rev": "1-a", "fullname": "Ann", "trashed": false}},
                        {"id": "c2", "seq": "3-x", "doc": {"_id": "c2", "_rev": "1-b", "fullname": "Bob", "trashed": true}}],
                    "last_seq": "3-x", "pending": 1}),
                "3-x" => json!({"results": [
                        {"id": "c3", "seq": "4-x", "doc": {"_id": "c3", "_rev": "1-c", "fullname": "Cy"}}],
                    "last_seq": "4-x", "pending": 0}),
                "4-x" => json!({"results": [
                        {"id": "c1", "seq": "5-x", "deleted": true, "doc": {"_id": "c1", "_rev": "2-a", "_deleted": true}},
                        {"id": "c3", "seq": "6-x", "doc": {"_id": "c3", "_rev": "2-c", "fullname": "Cy", "trashed": true}}],
                    "last_seq": "6-x", "pending": 0}),
                _ => json!({"results": [], "last_seq": since, "pending": 0}),
            };
            (200, body.to_string().into_bytes())
        }));
        let c = client(base);
        let mut s = Store::open_in_memory().unwrap();
        let spec = MirrorSpec::changes("io.cozy.contacts", Some(json!({"trashed": {"$ne": true}})))
            .unwrap();
        let r = spec.refresh(&c, &mut s).unwrap();
        let mut ids: Vec<_> = docs(&s, "io.cozy.contacts")
            .unwrap()
            .iter()
            .map(|d| d["_id"].as_str().unwrap().to_owned())
            .collect();
        ids.sort();
        assert_eq!(ids, vec!["c1", "c3"]);
        assert_eq!(r.upserted.len(), 2);
        assert_eq!(state(&s, "io.cozy.contacts").unwrap().unwrap().seq, "4-x");
        // Incremental: deletion and "no longer matching" both remove.
        let r = spec.refresh(&c, &mut s).unwrap();
        let mut del = r.deleted.clone();
        del.sort();
        assert_eq!(del, vec!["c1", "c3"]);
        assert!(docs(&s, "io.cozy.contacts").unwrap().is_empty());
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert!(calls[0].starts_with("/data/io.cozy.contacts/_changes?include_docs=true"));
        assert!(calls[2].ends_with("since=4-x"));
    }

    #[test]
    fn selector_subset() {
        let d = json!({"a": 1, "b": {"c": "x"}, "t": [1, 2], "z": null});
        assert!(matches(&d, &json!({"a": 1, "b.c": "x"})));
        assert!(!matches(&d, &json!({"a": 2})));
        assert!(matches(
            &d,
            &json!({"q": {"$exists": false}, "a": {"$gt": 0, "$lt": 2}})
        ));
        assert!(matches(
            &d,
            &json!({"$or": [{"a": 5}, {"b.c": {"$in": ["x", "y"]}}]})
        ));
        assert!(matches(
            &d,
            &json!({"a": {"$nin": [2, 3]}, "b.c": {"$ne": "y"}})
        ));
        assert!(check_selector(&json!({"a": {"$regex": "x"}})).is_err());
        assert!(check_selector(&json!({"$nor": []})).is_err());
        assert!(check_doctype("io.cozy.contacts").is_ok());
        assert!(check_doctype("io.cozy.x/../y").is_err());
    }
}
