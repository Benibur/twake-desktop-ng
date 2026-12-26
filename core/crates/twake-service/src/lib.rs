//! The sync service of one account, without its virtual file system: the engine ([`engine`]) and the
//! local JSON-RPC API ([`rpc`]). `twake-sync` puts the FUSE mount in front of it on Linux, `twake-vfs-macos` the File
//! Provider extension on macOS.
//!
//! The virtual file system plugs in through [`vfs::Vfs`].

pub mod engine;
mod kept;
pub mod rpc;
mod search_rpc;
pub mod vfs;
