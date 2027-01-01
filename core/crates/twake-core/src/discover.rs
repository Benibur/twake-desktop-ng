//! Discovery of the sharings the account is a member of (folder sharings, shared drives, our
//! own drives) and of the nested shared drives (P50, ADR 027). Shared by the Linux service
//! (`twake-sync`) and the Windows one (`twake-vfs`): both call [`discover_shares`] at startup,
//! every minute and when a drive's feed refuses them, and [`refresh_links`] after each pull.

use crate::api::Client;
use crate::store::{Share, Store};
use crate::{drive_feed, ops};
use std::collections::HashSet;

/// Discovers the sharings the account is a member of, from the sharings kept locally (P6 b):
/// the `io.cozy.sharings` mirror is refreshed first (`GET /sharings/doctype/io.cozy.files`:
/// every sharing with its members, rules and rights; also what the Drive window shows
/// offline), then:
/// - synchronized folder sharings (recipient side): the folder lives in the personal drive
///   (under "Partages reçus"); recorded with its read-only flag (the server does not refuse
///   writes in a read-only folder sharing: they would just never be propagated, so the client
///   refuses them, EACCES);
/// - shared drives (active, with a root): one changes feed each, shown under the local
///   "Drives partagés" folder. A drive that turned read-only holds its pending changes as
///   refused at once (P35), without waiting for the server to refuse them.
pub fn discover_shares(client: &Client, store: &mut Store) -> crate::Result<usize> {
    let me = client.base_url().trim_end_matches('/').to_owned();
    let mut n = 0;
    let mut seen: HashSet<String> = HashSet::new();
    let diff = crate::mirror::MirrorSpec::sharings().refresh(client, store)?;
    if diff.status != "ok" {
        return Err(crate::Error::Http {
            status: 403,
            body: "the sharings cannot be listed".into(),
        });
    }
    if diff.changed() {
        tracing::info!(
            changed = diff.upserted.len(),
            removed = diff.deleted.len(),
            "sharings kept locally updated"
        );
    }
    let all = crate::sharings::list(store, crate::sharings::Filter::All)?;
    for s in &all {
        let a = &s["attributes"];
        if a["owner"].as_bool() == Some(true) || a["drive"].as_bool() == Some(true) {
            continue;
        }
        if !a["active"].as_bool().unwrap_or(false) {
            continue;
        }
        let sid = s["id"].as_str().unwrap_or_default().to_owned();
        let Some(read_only) = member_read_only(a, &me) else {
            continue;
        };
        seen.insert(sid.clone());
        let was = share_of(store, &sid)?;
        // The recipient's copy of the shared folder references the sharing. Asked once: the
        // server gives this copy the same id for the whole life of the sharing.
        let root_id = match &was {
            Some(b) if b.kind == "folder" => b.root_id.clone(),
            _ => match shared_root_of(client, &sid)? {
                Some(id) => id,
                None => continue,
            },
        };
        let name = a["description"].as_str().unwrap_or("").to_owned();
        if let Some(b) = &was
            && b.read_only != read_only
        {
            // The owner changed our rights: said in the activity (writes in a read-only
            // shared folder are refused locally from now on, EACCES).
            tracing::info!(folder = %name, read_only, "shared folder: our rights changed");
            store.log_activity(
                if read_only {
                    "share_read_only"
                } else {
                    "share_writable"
                },
                serde_json::json!({"name": name, "sharing_id": sid, "kind": "folder"}),
            )?;
        }
        store.upsert_share(&Share {
            sharing_id: sid,
            kind: "folder".into(),
            root_id,
            name,
            read_only,
            owner: owner_name(a),
            instance: None,
        })?;
        n += 1;
    }
    // Shared drives (what `GET /sharings/drives` lists: active, with a root folder).
    let listed: Vec<serde_json::Value> = all
        .iter()
        .filter(|s| crate::sharings::keep(s, crate::sharings::Filter::Drives))
        .cloned()
        .collect();
    for s in &listed {
        seen.insert(s["id"].as_str().unwrap_or_default().to_owned());
    }
    // Sharings that disappeared (revoked, left, drive deleted), before the new ones (a drive
    // gone frees its local name). A drive is retired only once its feed refuses us too (a
    // listing glitch must not drop a drive).
    let before: std::collections::HashMap<String, Share> = store
        .shares()?
        .into_iter()
        .map(|s| (s.sharing_id.clone(), s))
        .collect();
    for share in store.shares()? {
        if seen.contains(&share.sharing_id) {
            continue;
        }
        if share.kind == "drive" {
            match client.changes(Some(&share.sharing_id), "0", 1) {
                Ok(_) => {
                    tracing::warn!(drive = %share.name, "drive not listed but still readable: kept");
                    continue;
                }
                Err(crate::Error::NotFound(_)) | Err(crate::Error::Http { status: 403, .. }) => {}
                Err(e) => return Err(e),
            }
        }
        tracing::warn!(name = %share.name, kind = %share.kind, "sharing removed: retired locally");
        let (gone, obsolete, _) = crate::recovery::retire_share(store, &share)?;
        store.extend_gone(&gone);
        for p in obsolete {
            let _ = std::fs::remove_file(p);
        }
    }
    // Known drives first: they keep their local name (M1, two drives of the same name).
    let mut listed = listed;
    listed.sort_by_key(|s| !before.contains_key(s["id"].as_str().unwrap_or_default()));
    let mut new_drive = false;
    for s in listed {
        let a = &s["attributes"];
        let sid = s["id"].as_str().unwrap_or_default().to_owned();
        let root_id = a["rules"][0]["values"][0]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        if a["owner"].as_bool() == Some(true) {
            // Our own drive: an ordinary folder of the personal drive (same feed), recorded
            // for the moves across its boundary (POST /sharings/drives/move).
            store.upsert_share(&Share {
                sharing_id: sid,
                kind: "owned_drive".into(),
                root_id,
                name: a["description"].as_str().unwrap_or("").to_owned(),
                read_only: false,
                owner: None,
                instance: Some(me.clone()),
            })?;
            n += 1;
            continue;
        }
        let read_only = member_read_only(a, &me).unwrap_or(false);
        let name = a["description"].as_str().unwrap_or("").to_owned();
        if store.last_seq(&drive_feed(&sid))?.is_none() {
            new_drive = true;
        }
        let local = store.drive_local_name(&root_id, &name)?;
        if local != name {
            tracing::info!(drive = %name, local = %local, "another shared drive has this name: shown as");
        }
        store.ensure_drive_root(&sid, &root_id, &local)?;
        // Read-only now (P35, seen in the sharings before any refusal): pending changes held
        // as refused, one alert for the drive.
        if before.get(&sid).is_some_and(|b| !b.read_only) && read_only {
            let until = crate::util::now_s() + ops::REFUSED_RETRY_S;
            let (k, first) = store.refuse_pending_of_drive(&sid, until)?;
            tracing::warn!(drive = %name, held = k, "shared drive turned read-only");
            store.log_activity(
                "drive_read_only",
                serde_json::json!({"drive": name, "sharing_id": sid, "held": k,
                    "reason": "the owner made this shared drive read-only for you: your \
                               changes stay on this device"}),
            )?;
            if first {
                store.log_activity(
                    "write_refused",
                    serde_json::json!({"drive": name, "sharing_id": sid, "read_only": true,
                        "path": null, "retry_in_s": ops::REFUSED_RETRY_S,
                        "reason": "the shared drive is read-only now: changes kept on this \
                                   device, tried again every 10 minutes"}),
                )?;
            }
        }
        // Writable again (P35): the changes it refused are sent at once.
        if before.get(&sid).is_some_and(|b| b.read_only) && !read_only {
            let k = store.requeue_refused(Some(&sid))?;
            tracing::info!(drive = %name, refused = k, "shared drive writable again");
            store.log_activity(
                "drive_writable",
                serde_json::json!({"drive": name, "sharing_id": sid, "retried": k}),
            )?;
        }
        store.upsert_share(&Share {
            sharing_id: sid,
            kind: "drive".into(),
            root_id,
            name,
            read_only,
            owner: owner_name(a),
            instance: a["members"][0]["instance"]
                .as_str()
                .map(|i| i.trim_end_matches('/').to_owned()),
        })?;
        n += 1;
    }
    if new_drive {
        tracing::info!("sharings: new shared drive(s), first pull follows");
    }
    Ok(n)
}

/// Recomputes the nested shared drives and their links in « Drives partagés » (P50); the rows
/// it drops (a drive found inside a shared folder) go to the kernel invalidation.
pub fn refresh_links(store: &mut Store) -> crate::Result<()> {
    let r = store.refresh_drive_links()?;
    store.extend_gone(&r.gone);
    for p in r.obsolete {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

/// The recorded sharing `sid`, if any.
pub fn share_of(store: &Store, sid: &str) -> crate::Result<Option<Share>> {
    Ok(store.shares()?.into_iter().find(|s| s.sharing_id == sid))
}

use crate::sharings::{member_read_only, owner_name};

/// Directory of the recipient referencing sharing `sid` (`referenced_by`).
fn shared_root_of(client: &Client, sid: &str) -> crate::Result<Option<String>> {
    let v = client.get_json(&format!(
        "/data/io.cozy.sharings/{sid}/relationships/references"
    ));
    let v = match v {
        Ok(v) => v,
        Err(crate::Error::NotFound(_)) => return Ok(None),
        Err(crate::Error::Http { status: 403, .. }) => return Ok(None),
        Err(e) => return Err(e),
    };
    Ok(v["data"]
        .as_array()
        .and_then(|a| a.iter().find_map(|d| d["id"].as_str().map(str::to_owned))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Credentials;
    use crate::sync::testserver;
    use serde_json::json;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// The sharings are read every minute: the folder of a sharing is only asked the first time. Our rights are still followed.
    #[test]
    fn the_folder_of_a_known_sharing_is_not_asked_again() {
        let read_only = Arc::new(AtomicBool::new(false));
        let now = read_only.clone();
        let (base, log) = testserver::start(Arc::new(move |req: &testserver::Request| {
            let ro = now.load(Ordering::Relaxed);
            let me = format!("http://{}", req.header("host").unwrap());
            let body = if req.target.ends_with("/s1/relationships/references") {
                json!({"data": [{"type": "io.cozy.files", "id": "our-copy"}]})
            } else {
                json!({"data": [{"type": "io.cozy.sharings", "id": "s1", "meta": {"rev": if ro { "2-b" } else { "1-a" }},
                    "attributes": {"description": "Projet", "active": true,
                        "members": [{"status": "owner", "instance": "https://alice.example"}, {"status": "ready", "instance": me, "read_only": ro}],
                        "rules": [{"doctype": "io.cozy.files", "values": ["our-copy"], "update": "sync"}]}}]})
            };
            (200, body.to_string().into_bytes())
        }));
        let client = Client::new(&Credentials {
            instance: base,
            access_token: "t".into(),
        })
        .unwrap();
        let mut store = Store::open_in_memory().unwrap();
        for ro in [false, true] {
            read_only.store(ro, Ordering::Relaxed);
            assert_eq!(discover_shares(&client, &mut store).unwrap(), 1);
            let share = share_of(&store, "s1").unwrap().unwrap();
            assert_eq!((share.root_id.as_str(), share.read_only), ("our-copy", ro));
        }
        let log = log.lock().unwrap();
        let folder = log.iter().filter(|t| t.contains("/references")).count();
        assert_eq!((folder, log.len()), (1, 3), "{log:?}");
    }
}
