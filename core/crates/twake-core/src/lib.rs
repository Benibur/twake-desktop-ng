//! Twake Desktop NG core library.
//!
//! - [`api`]: blocking client for the Twake (cozy-stack) files API.
//! - [`store`]: local SQLite store (WAL): remote tree keyed by server id, feeds, content cache index.
//! - [`sync`]: ingest of the remote changes feed (`/files/_changes`) into the store.
//! - [`cache`]: on-demand content cache (download, md5 check, atomic install).
//! - [`ops`]: executor of the offline queue (uploads, mkdir, rename/move, trash; If-Match).
//! - [`realtime`]: WebSocket `/realtime/` subscription to `io.cozy.files`, used as a signal.
//!
//! Identity of an item is always its server id, never its path (ADR 003).

pub mod api;
pub mod cache;
pub mod error;
pub mod model;
pub mod ops;
pub mod realtime;
pub mod store;
pub mod sync;
pub mod util;

pub use error::{Error, Result};

/// Server id of the root directory of a Twake Drive.
pub const ROOT_DIR_ID: &str = "io.cozy.files.root-dir";
/// Server id of the trash directory (hidden from the mount).
pub const TRASH_DIR_ID: &str = "io.cozy.files.trash-dir";
/// Feed name of the personal drive in the `feeds` table.
pub const PERSONAL_FEED: &str = "personal";
