//! The sync service of one account on macOS (ADR 037).
//!
//! macOS keeps its own copy of the tree. The File Provider extension (Swift, `macos/`) turns each request of the system
//! into one method `fp.*` of the local API ([`fs::MacFs`]); this crate answers from the store, without waiting for the
//! server unless a content has to be downloaded. The engine, the queue and the rest of the API are those of Linux
//! (`twake-service`). The supervisor (Swift) starts one service per account and tells macOS when something changed
//! (`fp.watch`).
//!
//! Contents do not go through the socket: they are files of the exchange folder, cloned on one side and moved on the
//! other. Whoever receives one owns it.

pub mod contents;
pub mod fs;
pub mod item;
pub mod names;
pub mod open;
