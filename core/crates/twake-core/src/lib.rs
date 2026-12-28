//! Twake Desktop NG core library.
//!
//! - [`api`]: blocking client for the Twake (cozy-stack) files API (personal and shared drives).
//! - [`store`]: local SQLite store (WAL): sparse three-state tree keyed by server id, feeds,
//!   content cache index, offline queue, conflicts, activity log, settings.
//! - [`sync`]: ingest of the remote changes feeds (`/files/_changes`, shared drives) into the store.
//! - [`planner`]: three-state comparison and conflict rules (architecture § 4.4, § 4.5).
//! - [`cache`]: on-demand content cache (download, md5 check, atomic install), pending
//!   folder promotion, LRU eviction.
//! - [`ops`]: executor of the offline queue (uploads in parallel, mkdir, rename/move, trash,
//!   restore; If-Match).
//! - [`revert`]: undoing a change the server refused for good (`ops.revert`), contents kept
//!   in « Récupérés ».
//! - [`netwatch`]: fast offline detection (rtnetlink; NetworkManager over D-Bus when present).
//! - [`secrets`]: OAuth account in the OS secret store (Secret Service, Credential Manager).
//! - [`editlock`]: edit locks of the office editor (server changes held back, ADR 016).
//! - [`search`]: name search over the local tree (launcher), in-memory folded index.
//! - [`realtime`]: WebSocket `/realtime/` subscription to `io.cozy.files` (and the mirrored
//!   doctypes), used as a signal.
//! - [`mirror`]: generic local mirror of a server doctype (first: `io.cozy.sharings`, P6 b).
//! - [`sharings`]: the sharings mirror read for the sync (rights, P35) and the Drive window.
//! - [`nested`]: shared drives inside another drive or a shared folder (one representation, P50).
//! - [`replicated_fs`]: change log and trash view for a system that keeps its own copy of the
//!   tree (macOS File Provider, ADR 037).
//!
//! Identity of an item is always its server id, never its path (ADR 003).

pub mod api;
pub mod cache;
pub mod discover;
pub mod drives;
pub mod editlock;
pub mod error;
pub mod fulltext;
pub mod mirror;
pub mod model;
pub mod names;
pub mod nested;
pub mod netwatch;
pub mod ops;
pub mod planner;
pub mod realtime;
pub mod recovery;
pub mod replicated_fs;
pub mod revert;
pub mod search;
pub mod secrets;
pub mod settings;
pub mod sharings;
pub mod store;
pub mod sync;
pub mod transfer;
pub mod util;
pub mod views;

pub use error::{Error, Result};

/// Server id of the root directory of a Twake Drive.
pub const ROOT_DIR_ID: &str = "io.cozy.files.root-dir";
/// Server id of the trash directory (hidden from the mount).
pub const TRASH_DIR_ID: &str = "io.cozy.files.trash-dir";
/// Server id of the platform's technical folder holding received folder sharings ("Partages
/// reçus"): hidden from the mount, its content shown at the root (Ben, 2026-12-15, 2.3).
pub const SHARED_WITH_ME_DIR_ID: &str = "io.cozy.files.shared-with-me-dir";
/// Mime type of the `.url` shortcuts the platform drops (shared drives, pending sharings).
pub const SHORTCUT_MIME: &str = "application/internet-shortcut";
/// Id of the local-only folder holding the shared drives ("Drives partagés"); never sent.
pub const SHARED_DRIVES_DIR_ID: &str = "local.shared-drives-dir";
/// Name of that folder in the mount.
pub const SHARED_DRIVES_DIR_NAME: &str = "Drives partagés";
/// Feed name of the personal drive in the `feeds` table.
pub const PERSONAL_FEED: &str = "personal";

/// Shared drive id of a feed name (`drive:<sharing id>`), None for the personal drive.
pub fn drive_of(feed: &str) -> Option<&str> {
    feed.strip_prefix("drive:")
}

/// Feed name of a shared drive.
pub fn drive_feed(sharing_id: &str) -> String {
    format!("drive:{sharing_id}")
}
