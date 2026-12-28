//! Settings owned by the service (table `settings`), read by the engine at each cycle and
//! exposed by the JSON-RPC API (`settings.get` / `settings.set`). Interface-only preferences
//! (notifications, start at login…) stay in the application's configuration.

use crate::store::Store;
use crate::{Error, Result};

/// Values of the service settings, with their defaults.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Settings {
    /// Size limit of the automatic cache (pinned contents excluded).
    pub cache_limit_bytes: u64,
    /// Free space to keep on the cache's file system: below it, the least recently opened
    /// contents are evicted even under the limit (0 = no threshold).
    pub min_free_bytes: u64,
    /// Contents not opened for this many days are evicted (0 = never).
    pub evict_after_days: u64,
    /// Upload / download bandwidth limits, bytes per second (0 = unlimited).
    pub upload_limit_bps: u64,
    pub download_limit_bps: u64,
    /// Download pinned contents in the background on a metered connection too.
    pub prefetch_on_metered: bool,
    /// Local full-text index of the contents on the device (`twake-index`): on, and its size
    /// limit (over it, the contents no longer on the device are dropped first; P14).
    pub index_enabled: bool,
    pub index_limit_bytes: u64,
    /// Folders (server ids) whose files are not indexed, at any depth; their files already
    /// indexed are dropped.
    pub index_exclude: Vec<String>,
}

/// Default size limit of the full-text index: 2 GB.
pub const DEFAULT_INDEX_LIMIT: u64 = 2 * 1024 * 1024 * 1024;

impl Default for Settings {
    fn default() -> Self {
        Self {
            cache_limit_bytes: crate::store::DEFAULT_CACHE_LIMIT,
            min_free_bytes: 1_000_000_000,
            evict_after_days: 0,
            upload_limit_bps: 0,
            download_limit_bps: 0,
            prefetch_on_metered: false,
            index_enabled: true,
            index_limit_bytes: DEFAULT_INDEX_LIMIT,
            index_exclude: Vec::new(),
        }
    }
}

const KEYS: &[&str] = &[
    "cache_limit_bytes",
    "min_free_bytes",
    "evict_after_days",
    "upload_limit_bps",
    "download_limit_bps",
    "prefetch_on_metered",
    "index_enabled",
    "index_limit_bytes",
    "index_exclude",
];

/// Settings holding a list of strings (stored as a JSON array).
const LIST_KEYS: &[&str] = &["index_exclude"];

/// Settings holding a boolean (the others are non-negative integers).
const BOOL_KEYS: &[&str] = &["prefetch_on_metered", "index_enabled"];

impl Settings {
    pub fn load(store: &Store) -> Result<Self> {
        let d = Self::default();
        let num = |k: &str, def: u64| -> Result<u64> {
            Ok(store
                .setting(k)?
                .and_then(|v| v.parse().ok())
                .unwrap_or(def))
        };
        let flag = |k: &str, def: bool| -> Result<bool> {
            Ok(store.setting(k)?.map(|v| v == "true").unwrap_or(def))
        };
        Ok(Self {
            cache_limit_bytes: num("cache_limit_bytes", d.cache_limit_bytes)?,
            min_free_bytes: num("min_free_bytes", d.min_free_bytes)?,
            evict_after_days: num("evict_after_days", d.evict_after_days)?,
            upload_limit_bps: num("upload_limit_bps", d.upload_limit_bps)?,
            download_limit_bps: num("download_limit_bps", d.download_limit_bps)?,
            prefetch_on_metered: flag("prefetch_on_metered", d.prefetch_on_metered)?,
            index_enabled: flag("index_enabled", d.index_enabled)?,
            index_limit_bytes: num("index_limit_bytes", d.index_limit_bytes)?,
            index_exclude: store
                .setting("index_exclude")?
                .and_then(|v| serde_json::from_str(&v).ok())
                .unwrap_or(d.index_exclude),
        })
    }

    /// Validates and stores the fields present in `patch` (JSON object); unknown keys or
    /// wrong types are refused before anything is written. Returns the new settings.
    pub fn update(store: &Store, patch: &serde_json::Value) -> Result<Self> {
        let obj = patch
            .as_object()
            .ok_or_else(|| Error::Other("settings: object expected".into()))?;
        let mut writes: Vec<(&str, String)> = Vec::new();
        for (k, v) in obj {
            let Some(key) = KEYS.iter().find(|x| **x == k.as_str()) else {
                return Err(Error::Other(format!(
                    "unknown setting {k} (known: {})",
                    KEYS.join(", ")
                )));
            };
            let value = if LIST_KEYS.contains(key) {
                let list = v
                    .as_array()
                    .filter(|a| a.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty())))
                    .ok_or_else(|| Error::Other(format!("{k}: array of strings expected")))?;
                serde_json::to_string(list).map_err(|e| Error::Other(e.to_string()))?
            } else if BOOL_KEYS.contains(key) {
                v.as_bool()
                    .ok_or_else(|| Error::Other(format!("{k}: boolean expected")))?
                    .to_string()
            } else {
                v.as_u64()
                    .ok_or_else(|| Error::Other(format!("{k}: non-negative integer expected")))?
                    .to_string()
            };
            writes.push((key, value));
        }
        for (k, v) in writes {
            store.set_setting(k, &v)?;
        }
        Self::load(store)
    }

    /// Applies the process-wide parts (bandwidth limits).
    pub fn apply_limits(&self) {
        crate::transfer::set_limits(self.upload_limit_bps, self.download_limit_bps);
    }
}

/// Free bytes on the file system holding `path` (None when unknown).
#[cfg(unix)]
pub fn free_bytes(path: &std::path::Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: statvfs fills the zeroed struct; `c` is a valid NUL-terminated path.
    unsafe {
        let mut st: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c.as_ptr(), &mut st) != 0 {
            return None;
        }
        Some(st.f_bavail as u64 * st.f_frsize as u64)
    }
}

#[cfg(not(unix))]
pub fn free_bytes(_path: &std::path::Path) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_update_and_validation() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(Settings::load(&s).unwrap(), Settings::default());
        let n = Settings::update(
            &s,
            &serde_json::json!({"upload_limit_bps": 500000, "prefetch_on_metered": true}),
        )
        .unwrap();
        assert_eq!((n.upload_limit_bps, n.prefetch_on_metered), (500000, true));
        let n = Settings::update(
            &s,
            &serde_json::json!({"index_enabled": false, "index_limit_bytes": 1000}),
        )
        .unwrap();
        assert_eq!((n.index_enabled, n.index_limit_bytes), (false, 1000));
        assert!(Settings::update(&s, &serde_json::json!({"index_enabled": 1})).is_err());
        let n = Settings::update(&s, &serde_json::json!({"index_exclude": ["d1", "d2"]})).unwrap();
        assert_eq!(n.index_exclude, vec!["d1".to_owned(), "d2".to_owned()]);
        assert!(Settings::update(&s, &serde_json::json!({"index_exclude": "d1"})).is_err());
        assert!(Settings::update(&s, &serde_json::json!({"index_exclude": [""]})).is_err());
        assert!(Settings::update(&s, &serde_json::json!({"nope": 1})).is_err());
        assert!(Settings::update(&s, &serde_json::json!({"min_free_bytes": -1})).is_err());
        assert!(Settings::update(&s, &serde_json::json!({"evict_after_days": 3, "x": 1})).is_err());
        assert_eq!(
            Settings::load(&s).unwrap().evict_after_days,
            0,
            "nothing written"
        );
        // Free space is only measured on Unix (the Windows service has no content cache).
        #[cfg(unix)]
        assert!(free_bytes(std::path::Path::new("/")).is_some());
    }
}
