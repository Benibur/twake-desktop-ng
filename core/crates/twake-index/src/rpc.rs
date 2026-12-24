//! JSON-RPC methods of the local full-text index, shared by the Linux (`twake-sync`) and
//! Windows (`twake-vfs`) services. Each service only formats its items (its `search.names`
//! item: path, state, `available`...).
//!
//! - `search.query {q, limit?, type?, dir?, classes?, after?, before?, drive?, snippet_chars?,
//!   snippet_from?}`:
//!   names of the whole tree (offline included) and contents indexed on the device, merged;
//!   each item is the service's item plus `score`, `match` (`name`, `content` or `both`) and,
//!   for a content match, `snippet`: `[{text, hl}]` segments (`hl`: a matched word), from rank
//!   `snippet_from` on (a client paging through the results needs them for its page only).
//!   `available: false` on a content match: found in the text kept after the content left the
//!   device (P14), the network is needed to open it.
//! - `search.status`: figures of the indexer (documents, queue, pause, size, failures).
//! - `search.reindex {id}` or `{all: true}`: forget what was done and index again.

use crate::indexer::Handle;
use crate::search::Filters;
use serde_json::{Value, json};
use twake_core::store::{Node, Store};

/// Error of a method: a JSON-RPC error (code, message) or an error of the index / store.
#[derive(Debug)]
pub enum RpcFailure {
    Invalid(i64, String),
    Index(crate::Error),
}

impl From<crate::Error> for RpcFailure {
    fn from(e: crate::Error) -> Self {
        Self::Index(e)
    }
}

impl From<twake_core::Error> for RpcFailure {
    fn from(e: twake_core::Error) -> Self {
        Self::Index(e.into())
    }
}

fn invalid(code: i64, msg: &str) -> RpcFailure {
    RpcFailure::Invalid(code, msg.to_owned())
}

/// `search.query`. `item` formats a node as the service's `search.names` item.
pub fn query(
    store: &Store,
    handle: Option<&Handle>,
    params: &Value,
    mut item: impl FnMut(&Node) -> Result<Value, RpcFailure>,
) -> Result<Value, RpcFailure> {
    let t0 = std::time::Instant::now();
    let q = params["q"].as_str().unwrap_or("");
    let limit = params["limit"].as_u64().unwrap_or(50).clamp(1, 200) as usize;
    let snippet_chars = params["snippet_chars"]
        .as_u64()
        .unwrap_or(160)
        .clamp(40, 1000) as usize;
    let snippet_from = params["snippet_from"].as_u64().unwrap_or(0) as usize;
    let mut f = Filters {
        dirs: match params["type"].as_str() {
            Some("directory") => Some(true),
            Some("file") => Some(false),
            None => None,
            Some(_) => return Err(invalid(-32602, "\"type\": file | directory")),
        },
        after: params["after"].as_i64(),
        before: params["before"].as_i64(),
        feed: params["drive"].as_str().map(str::to_owned),
        ..Default::default()
    };
    if let Some(p) = params["dir"].as_str() {
        let d = store
            .resolve(p)?
            .ok_or_else(|| invalid(-32004, "no such folder"))?;
        if !d.is_dir() {
            return Err(invalid(-32602, "not a folder"));
        }
        f.under = Some(d.ino);
    }
    if let Some(c) = params["classes"].as_array() {
        f.classes = c
            .iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
    }
    let r = crate::search::search(
        store,
        handle.map(|h| h.index.as_ref()),
        q,
        &f,
        limit,
        snippet_chars,
        snippet_from,
    )?;
    let mut items = Vec::with_capacity(r.items.len());
    for it in &r.items {
        let Some(n) = store.node_by_ino(it.ino)? else {
            continue;
        };
        let mut v = item(&n)?;
        v["score"] = json!(it.score);
        v["match"] = json!(match (it.name_match, it.snippet.is_some()) {
            (true, true) => "both",
            (true, false) => "name",
            _ => "content",
        });
        if let Some(s) = &it.snippet {
            v["snippet"] = s
                .iter()
                .map(|(t, hl)| json!({"text": t, "hl": hl}))
                .collect();
        }
        items.push(v);
    }
    let index = handle.map(|h| {
        let st = h.status.lock().unwrap();
        json!({"documents": st.documents, "queued": st.queued, "paused": st.paused})
    });
    Ok(
        json!({"items": items, "name_total": r.name_total, "content_hits": r.content_hits,
        "index": index, "took_ms": t0.elapsed().as_secs_f64() * 1000.0}),
    )
}

/// `search.status`.
pub fn status(handle: Option<&Handle>) -> Result<Value, RpcFailure> {
    let Some(h) = handle else {
        return Ok(json!({"available": false}));
    };
    let st = h.status.lock().unwrap().clone();
    let mut v = json!(st);
    v["available"] = json!(true);
    v["counts"] = json!(h.counts()?);
    v["sandbox"] = json!(crate::sandbox::confinement());
    v["failures"] = h
        .failures(20)?
        .into_iter()
        .map(|(id, e)| json!({"id": id, "error": e}))
        .collect();
    Ok(v)
}

/// `search.reindex`.
pub fn reindex(handle: Option<&Handle>, params: &Value) -> Result<Value, RpcFailure> {
    let h = handle.ok_or_else(|| invalid(-32000, "full-text index not available"))?;
    match (params["id"].as_str(), params["all"].as_bool()) {
        (Some(id), _) => h.reindex(Some(id.to_owned())),
        (None, Some(true)) => h.reindex(None),
        _ => return Err(invalid(-32602, "{\"id\": …} or {\"all\": true}")),
    }
    Ok(json!({"started": true}))
}
