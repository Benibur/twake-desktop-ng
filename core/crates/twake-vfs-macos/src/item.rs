//! An item as the extension receives it.

use crate::names::trash_name;
use serde_json::{Value, json};
use twake_core::replica::Place;
use twake_core::store::{Node, Store};
use twake_core::{ROOT_DIR_ID, Result, SHARED_DRIVES_DIR_ID, names};
use twake_service::engine::Shared;

/// Version of the content of `n`: what the system gives back as the base of an edit.
pub fn content_version(n: &Node) -> String {
    match &n.md5 {
        _ if n.is_dir() => "dir".into(),
        Some(m) => m.clone(),
        None => format!("rev:{}", n.rev),
    }
}

/// True for the items that belong to the structure of the account: the root, « Drives partagés » and the root of each
/// shared drive. They cannot be renamed, moved nor deleted.
pub fn fixed(n: &Node) -> bool {
    n.id == ROOT_DIR_ID
        || n.id == SHARED_DRIVES_DIR_ID
        || n.parent_id.as_deref() == Some(SHARED_DRIVES_DIR_ID)
}

/// True when this account can change `n`, or put something in it for a folder.
pub fn open(store: &Store, n: &Node) -> Result<bool> {
    Ok(n.id != SHARED_DRIVES_DIR_ID && !store.is_read_only(n)?)
}

/// Fields:
/// - `id`, `parent` (number of the folder, or `"trash"`), `name`, `dir`, `size`, `mtime`, `exec`;
/// - `content`: version of the content; `meta`: version of everything else;
/// - `uploaded`: false while the server does not have this content (the system must keep it); `uploading`: being sent;
/// - `read_only`: this account cannot change the item, nor put anything in it for a folder;
/// - `fixed` (see [`fixed`]), `pinned` (« Toujours disponible hors ligne »);
/// - `used`, `extra`: what this computer alone knows, given back as it came;
/// - `state`: `conflict`, `pending` or null, for the badges.
pub fn json(store: &Store, shared: &Shared, n: &Node, place: Place) -> Result<Value> {
    let attrs = store.replica_attrs(n)?;
    let local = n.is_tmp() || n.local_content;
    let waiting = local || n.local_moved || store.has_pending_ops(n.ino)?;
    let state = if store.in_open_conflict(n.ino)? {
        Some("conflict")
    } else if waiting {
        Some("pending")
    } else {
        None
    };
    let mtime = match attrs.mtime {
        Some(t) => t,
        None if n.mtime > 0 => n.mtime as f64,
        // « Drives partagés » only exists here: it takes the date of the account.
        None => store
            .node_by_id(ROOT_DIR_ID)?
            .map_or(0.0, |r| r.mtime as f64),
    };
    let name = match place {
        Place::Folder(_) => n.name.clone(),
        Place::Trash => attrs
            .trash_name
            .unwrap_or_else(|| trash_name(&n.name, n.is_dir())),
    };
    let mut v = json!({
        "id": n.ino,
        "parent": match place { Place::Trash => json!("trash"), Place::Folder(p) => json!(p) },
        "name": names::local_name(&name),
        "dir": n.is_dir(),
        "mtime": mtime,
        "exec": n.executable && !n.is_dir(),
        "uploaded": !local,
        "read_only": !open(store, n)?,
        "fixed": fixed(n),
        "pinned": store.is_pinned(n)?,
        "used": attrs.last_used,
        "extra": attrs.extra.as_deref().and_then(|e| serde_json::from_str::<Value>(e).ok()),
        "state": state,
    });
    let meta = twake_core::util::md5_base64(v.to_string().as_bytes());
    let o = v.as_object_mut().expect("an object");
    o.insert("meta".into(), json!(meta[..16]));
    o.insert("content".into(), json!(content_version(n)));
    o.insert("size".into(), json!(n.size));
    // Not in the version: it changes on its own, and tells nothing the next change will not.
    o.insert(
        "uploading".into(),
        json!(shared.inflight.lock().unwrap().contains(&n.ino)),
    );
    Ok(v)
}
