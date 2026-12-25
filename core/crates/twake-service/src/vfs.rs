//! What the engine and the local API ask of the virtual file system in front of them.

use crate::engine::Shared;
use crate::rpc::{RpcError, err};
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;
use twake_core::Error;
use twake_core::names::local_name;
use twake_core::store::{Node, Store};

/// The virtual file system that shows the tree to the operating system.
pub trait Vfs: Send + Sync {
    /// The tree changed in the store by other means than this file system (server changes, planner
    /// decisions, API actions): make the system see it. `gone`: inodes of the rows deleted meanwhile.
    fn changed(&self, store: &Store, gone: &[u64]);

    /// Figures of this file system, added to the answer of the `status` method.
    fn figures(&self) -> serde_json::Map<String, serde_json::Value> {
        serde_json::Map::new()
    }

    /// True when the system keeps the contents of the files itself (macOS File Provider): the engine then keeps
    /// nothing in the content cache, downloads nothing ahead and evicts nothing.
    fn keeps_contents(&self) -> bool {
        false
    }

    /// The user asks to free the contents of the items `ids`, of which the content cache has no file: they are the
    /// system's ([`Vfs::keeps_contents`]).
    fn free(&self, _ids: &[String]) {}

    /// Name of `n` in its folder, as the system shows it.
    fn shown_name(&self, _store: &Store, n: &Node) -> Result<String, Error> {
        Ok(local_name(&n.name).into_owned())
    }

    /// Item the system shows under `name` in the folder `dir`.
    fn shown_child(&self, store: &Store, dir: &Node, name: &str) -> Result<Option<Node>, Error> {
        store.lookup_child(&dir.id, name)
    }

    /// A method of the local API that belongs to this file system. `event` sends a notification to the caller before
    /// the answer (progress, long polling); it returns false once the caller is gone.
    fn call(
        &self,
        _store: &mut Store,
        _shared: &Arc<Shared>,
        method: &str,
        _params: &Value,
        _event: &mut dyn FnMut(Value) -> bool,
    ) -> Result<Value, RpcError> {
        Err(err(-32601, format!("method not found: {method}")))
    }
}

/// Sync state of a node, by priority: conflict > syncing > pending > pinned > cached > online
/// (`user.twake.state` of the mount, `state` of the `item.info` RPC).
pub fn item_state(store: &Store, shared: &Shared, node: &Node) -> Result<&'static str, Error> {
    if store.in_open_conflict(node.ino)? {
        return Ok("conflict");
    }
    if shared.inflight.lock().unwrap().contains(&node.ino) {
        return Ok("syncing");
    }
    if node.is_tmp() || node.local_content || node.local_moved || store.has_pending_ops(node.ino)? {
        return Ok("pending");
    }
    let pinned = store.is_pinned(node)?;
    if node.is_dir() {
        return Ok(if pinned { "pinned" } else { "online" });
    }
    // An empty file has no content to download: always available.
    let present = node.size == 0
        || store
            .cache_valid_for(node)?
            .is_some_and(|e| shared.vfs.keeps_contents() || Path::new(&e.path).exists());
    Ok(match (present, pinned) {
        (true, true) => "pinned",
        (true, false) => "cached",
        (false, _) => "online",
    })
}
