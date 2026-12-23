//! JSON-RPC methods of the local full-text index (ADR 028, `twake_index`):
//!
//! - `search.query {q, limit?, type?, dir?, classes?, after?, before?, drive?, snippet_chars?}`:
//!   names of the whole tree (offline included) and contents indexed on the device, merged;
//!   each item is the launcher's item (`search.names`) plus `score`, `match` (`name`, `content`
//!   or `both`) and, for a content match, `snippet`: `[{text, hl}]` segments (`hl`: a matched
//!   word). `available: false` on a content match: found in the text kept after the content left
//!   the cache (P14), the network is needed to open it.
//! - `search.status`: figures of the indexer (documents, queue, pause, size, failures).
//! - `search.reindex {id}` or `{all: true}`: forget what was done and index again.

use crate::engine::Shared;
use crate::rpc::{RpcError, err, item_json};
use serde_json::{Value, json};
use twake_core::store::Store;
use twake_index::search::Filters;

impl From<twake_index::Error> for RpcError {
    fn from(e: twake_index::Error) -> Self {
        match e {
            twake_index::Error::Core(c) => c.into(),
            e => err(-32000, e.to_string()),
        }
    }
}

pub fn query(store: &Store, shared: &Shared, params: &Value) -> Result<Value, RpcError> {
    let t0 = std::time::Instant::now();
    let q = params["q"].as_str().unwrap_or("");
    let limit = params["limit"].as_u64().unwrap_or(50).clamp(1, 200) as usize;
    let snippet_chars = params["snippet_chars"]
        .as_u64()
        .unwrap_or(160)
        .clamp(40, 1000) as usize;
    let mut f = Filters {
        dirs: match params["type"].as_str() {
            Some("directory") => Some(true),
            Some("file") => Some(false),
            None => None,
            Some(_) => return Err(err(-32602, "\"type\": file | directory")),
        },
        after: params["after"].as_i64(),
        before: params["before"].as_i64(),
        feed: params["drive"].as_str().map(str::to_owned),
        ..Default::default()
    };
    if let Some(p) = params["dir"].as_str() {
        let d = store
            .resolve(p)?
            .ok_or_else(|| err(-32004, "no such folder"))?;
        if !d.is_dir() {
            return Err(err(-32602, "not a folder"));
        }
        f.under = Some(d.ino);
    }
    if let Some(c) = params["classes"].as_array() {
        f.classes = c
            .iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
    }
    let ix = shared.index.get();
    let r = twake_index::search::search(
        store,
        ix.map(|h| h.index.as_ref()),
        q,
        &f,
        limit,
        snippet_chars,
    )?;
    let mut items = Vec::with_capacity(r.items.len());
    for it in &r.items {
        let Some(n) = store.node_by_ino(it.ino)? else {
            continue;
        };
        let mut v = item_json(store, shared, &n)?;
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
    let index = ix.map(|h| {
        let st = h.status.lock().unwrap();
        json!({"documents": st.documents, "queued": st.queued, "paused": st.paused})
    });
    Ok(
        json!({"items": items, "name_total": r.name_total, "content_hits": r.content_hits,
        "index": index, "took_ms": t0.elapsed().as_secs_f64() * 1000.0}),
    )
}

pub fn status(shared: &Shared) -> Result<Value, RpcError> {
    let Some(h) = shared.index.get() else {
        return Ok(json!({"available": false}));
    };
    let st = h.status.lock().unwrap().clone();
    let mut v = json!(st);
    v["available"] = json!(true);
    v["counts"] = json!(h.counts()?);
    v["sandbox"] = json!(twake_index::sandbox::confinement());
    v["failures"] = h
        .failures(20)?
        .into_iter()
        .map(|(id, e)| json!({"id": id, "error": e}))
        .collect();
    Ok(v)
}

pub fn reindex(shared: &Shared, params: &Value) -> Result<Value, RpcError> {
    let h = shared
        .index
        .get()
        .ok_or_else(|| err(-32000, "full-text index not available"))?;
    match (params["id"].as_str(), params["all"].as_bool()) {
        (Some(id), _) => h.reindex(Some(id.to_owned())),
        (None, Some(true)) => h.reindex(None),
        _ => return Err(err(-32602, "{\"id\": …} or {\"all\": true}")),
    }
    Ok(json!({"started": true}))
}
