//! What the engine and the local API ask of the virtual file system in front of them.

use crate::engine::Shared;
use std::path::Path;
use twake_core::Error;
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
            .is_some_and(|e| Path::new(&e.path).exists());
    Ok(match (present, pinned) {
        (true, true) => "pinned",
        (true, false) => "cached",
        (false, _) => "online",
    })
}
