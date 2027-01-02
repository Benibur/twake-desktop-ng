//! An item as the extension receives it.

use crate::names::trash_name;
use serde_json::{Value, json};
use twake_core::names::local_name;
use twake_core::replicated_fs::{Place, content_version};
use twake_core::store::{Node, Store};
use twake_core::{ROOT_DIR_ID, Result, SHARED_DRIVES_DIR_ID};
use twake_service::engine::Shared;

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

/// Start of the version `meta` of an item shown in the trash.
const TRASHED: &str = "trash.";

/// True when `meta` was the version of an item shown in the trash.
pub fn was_in_trash(meta: &str) -> bool {
    meta.starts_with(TRASHED)
}

/// Fields:
/// - `id`, `parent` (number of the folder, or `"trash"`), `name`, `dir`, `size`, `mtime`, `exec`;
/// - `content`: version of the content; `meta`: version of everything else (see [`was_in_trash`]);
/// - `uploaded`: false while the server does not have this content (the system must keep it); `uploading`: being sent;
/// - `read_only`: this account cannot change the item, nor put anything in it for a folder;
/// - `known`: the server knows the item, which is neither new nor « Drives partagés »;
/// - `fixed` (see [`fixed`]);
/// - `kept`: « Toujours conserver sur cet appareil », asked for this very item (the system applies it to what a folder holds);
/// - `pinned`: the system downloads it on its own (within a minute for a new item) and keeps it. One that is `kept`, a file of
///   an open conflict, or the copy of a settled one, until it has come;
/// - `used`, `extra`: what this computer alone knows, given back as it came;
/// - `state`: `conflict`, `pending` or null, for the badges.
///
/// The system only reads an item again when it changes: whoever adds a field here, or has the extension make something else
/// of one, raises `FORMAT` in `twake_core::replicated_fs`.
pub fn json(store: &Store, shared: &Shared, n: &Node, place: Place) -> Result<Value> {
    let attrs = store.replica_attrs(n)?;
    let local = n.is_tmp() || n.local_content;
    let waiting = local || n.local_moved || store.has_pending_ops(n.ino)?;
    let conflict = store.in_open_conflict(n.ino)?;
    let state = if conflict {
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
    let name = match (place, attrs.trash_name) {
        (Place::Folder(_), _) => store.replica_name(n.ino, &n.name)?,
        (Place::Trash, Some(given)) => given,
        (Place::Trash, None) => local_name(&trash_name(&n.name, n.is_dir())).into_owned(),
    };
    let mut v = json!({
        "id": n.ino,
        "parent": match place { Place::Trash => json!("trash"), Place::Folder(p) => json!(p) },
        "name": name,
        "dir": n.is_dir(),
        "mtime": mtime,
        "exec": n.executable && !n.is_dir(),
        "uploaded": !local,
        "read_only": !open(store, n)?,
        "known": !n.is_tmp() && n.id != SHARED_DRIVES_DIR_ID,
        "fixed": fixed(n),
        "kept": n.pinned,
        "pinned": n.pinned || conflict || store.replica_copy_to_come(n.ino)?,
        "used": attrs.last_used,
        "extra": attrs.extra.as_deref().and_then(|e| serde_json::from_str::<Value>(e).ok()),
        "state": state,
    });
    let all = twake_core::util::md5_base64(v.to_string().as_bytes());
    let trash = if place == Place::Trash { TRASHED } else { "" };
    let o = v.as_object_mut().expect("an object");
    o.insert("meta".into(), json!(format!("{trash}{}", &all[..16])));
    o.insert("content".into(), json!(content_version(n)));
    o.insert("size".into(), json!(n.size));
    // Not in the version: it changes on its own, and tells nothing the next change will not.
    o.insert(
        "uploading".into(),
        json!(shared.inflight.lock().unwrap().contains(&n.ino)),
    );
    Ok(v)
}
