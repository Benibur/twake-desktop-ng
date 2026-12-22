//! The sharings kept locally (P6 b): the `io.cozy.sharings` mirror (see [`crate::mirror`])
//! read for the sync (our rights in each shared folder and drive, P35) and for the Drive
//! window offline (« Partagés avec moi / par moi », sharing badges of the items).

use crate::Result;
use crate::mirror::{self, SHARINGS};
use crate::store::Store;
use serde_json::Value;

/// Which sharings `sharings.list` returns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Filter {
    /// Every sharing kept (the answer of `GET /sharings/doctype/io.cozy.files`).
    All,
    /// Sharings the account owns (« Partagés par moi »).
    ByMe,
    /// Sharings the account is a recipient of (« Partagés avec moi »).
    WithMe,
    /// Active shared drives, owned or not (the answer of `GET /sharings/drives`).
    Drives,
}

impl std::str::FromStr for Filter {
    type Err = crate::Error;
    fn from_str(s: &str) -> Result<Self> {
        Ok(match s {
            "all" => Self::All,
            "by_me" => Self::ByMe,
            "with_me" => Self::WithMe,
            "drives" => Self::Drives,
            _ => {
                return Err(crate::Error::Other(format!(
                    "unknown filter {s:?} (all, by_me, with_me, drives)"
                )));
            }
        })
    }
}

/// Whether a sharing (JSON:API object) passes the filter.
pub fn keep(s: &Value, f: Filter) -> bool {
    let a = &s["attributes"];
    let owner = a["owner"].as_bool() == Some(true);
    match f {
        Filter::All => true,
        Filter::ByMe => owner,
        Filter::WithMe => !owner,
        Filter::Drives => {
            a["drive"].as_bool() == Some(true)
                && a["active"].as_bool() == Some(true)
                && a["rules"][0]["values"][0].is_string()
        }
    }
}

/// Sharings kept locally (JSON:API objects as the server listed them).
pub fn list(store: &Store, f: Filter) -> Result<Vec<Value>> {
    Ok(mirror::docs(store, SHARINGS)?
        .into_iter()
        .filter(|s| keep(s, f))
        .collect())
}

/// One sharing kept locally.
pub fn get(store: &Store, id: &str) -> Result<Option<Value>> {
    mirror::doc(store, SHARINGS, id)
}

/// Read-only flag of our membership (`members[i].read_only`, or a folder sharing without any
/// synchronized rule), None when we are not a member (`me`: URL of our instance).
pub fn member_read_only(a: &Value, me: &str) -> Option<bool> {
    let me = me.trim_end_matches('/');
    let members = a["members"].as_array()?;
    let mine = members.iter().find(|m| {
        m["instance"]
            .as_str()
            .is_some_and(|i| i.trim_end_matches('/') == me)
    })?;
    let no_sync = a["rules"].as_array().is_some_and(|rules| {
        !rules
            .iter()
            .any(|r| r["update"] == "sync" || r["add"] == "sync")
    });
    let drive = a["drive"].as_bool() == Some(true);
    Some(mine["read_only"].as_bool().unwrap_or(false) || (no_sync && !drive))
}

/// Name of the owner of a sharing (first member).
pub fn owner_name(a: &Value) -> Option<String> {
    a["members"][0]["public_name"]
        .as_str()
        .or(a["members"][0]["name"].as_str())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn filters_and_rights() {
        let me = "https://bob.example";
        let by_me = json!({"id": "a", "attributes": {"owner": true, "active": true,
            "members": [{"instance": me}], "rules": [{"values": ["d1"], "update": "sync"}]}});
        let drive_ro = json!({"id": "b", "attributes": {"drive": true, "active": true,
            "members": [{"public_name": "Alice", "instance": "https://alice.example"},
                {"instance": "https://bob.example/", "read_only": true}],
            "rules": [{"values": ["d2"], "update": "none"}]}});
        let one_way = json!({"id": "c", "attributes": {"active": true,
            "members": [{"name": "Claire", "instance": "https://claire.example"},
                {"instance": me}], "rules": [{"values": ["d3"], "update": "push"}]}});
        assert!(keep(&by_me, Filter::ByMe) && !keep(&by_me, Filter::WithMe));
        assert!(keep(&drive_ro, Filter::Drives) && keep(&drive_ro, Filter::WithMe));
        assert!(!keep(&one_way, Filter::Drives));
        assert_eq!(member_read_only(&drive_ro["attributes"], me), Some(true));
        // A drive without sync rules is still writable for a writer.
        let mut rw = drive_ro.clone();
        rw["attributes"]["members"][1]["read_only"] = json!(false);
        assert_eq!(member_read_only(&rw["attributes"], me), Some(false));
        // A folder sharing without a synchronized rule: read-only for us.
        assert_eq!(member_read_only(&one_way["attributes"], me), Some(true));
        assert_eq!(
            member_read_only(&one_way["attributes"], "https://x.example"),
            None
        );
        assert_eq!(
            owner_name(&drive_ro["attributes"]).as_deref(),
            Some("Alice")
        );
        assert_eq!(
            owner_name(&one_way["attributes"]).as_deref(),
            Some("Claire")
        );
        assert!("drives".parse::<Filter>().is_ok() && "x".parse::<Filter>().is_err());
    }
}
