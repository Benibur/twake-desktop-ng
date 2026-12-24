//! JSON-RPC methods of the local full-text index (ADR 028): `search.query`, `search.status`,
//! `search.reindex`, see `twake_index::rpc` (shared with the Windows service); the items are
//! this service's (`rpc::item_json`).

use crate::engine::Shared;
use crate::rpc::{RpcError, err, item_json};
use serde_json::Value;
use twake_core::store::Store;
use twake_index::rpc::RpcFailure;

impl From<twake_index::Error> for RpcError {
    fn from(e: twake_index::Error) -> Self {
        match e {
            twake_index::Error::Core(c) => c.into(),
            e => err(-32000, e.to_string()),
        }
    }
}

impl From<RpcFailure> for RpcError {
    fn from(e: RpcFailure) -> Self {
        match e {
            RpcFailure::Invalid(code, msg) => err(code, msg),
            RpcFailure::Index(e) => e.into(),
        }
    }
}

pub fn query(store: &Store, shared: &Shared, params: &Value) -> Result<Value, RpcError> {
    Ok(twake_index::rpc::query(
        store,
        shared.index.get(),
        params,
        |n| item_json(store, shared, n).map_err(|e| RpcFailure::Invalid(e.code, e.message)),
    )?)
}

pub fn status(shared: &Shared) -> Result<Value, RpcError> {
    Ok(twake_index::rpc::status(shared.index.get())?)
}

pub fn reindex(shared: &Shared, params: &Value) -> Result<Value, RpcError> {
    Ok(twake_index::rpc::reindex(shared.index.get(), params)?)
}
