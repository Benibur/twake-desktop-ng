//! The contents that macOS holds in the Twake Drive folder. The full-text index reads them (ADR 028), and the edits not sent
//! yet.
//!
//! macOS puts a downloaded file in its place after the answer of the service, and frees it when it wants. The service looks
//! at the file itself, at the last moment, and never has it downloaded (`twake_index::sandbox::macos::never_download`).

use serde_json::json;
use std::fs::{File, FileTimes, Metadata};
use std::io::{BufReader, copy, sink};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use twake_core::fulltext::LocalContent;
use twake_core::store::Store;
use twake_core::util::Md5Writer;
use twake_index::indexer::Contents;
use twake_service::engine::Shared;
use twake_service::rpc;

pub struct FolderContents {
    store: Mutex<Store>,
    shared: Arc<Shared>,
}

impl FolderContents {
    pub fn new(store: Store, shared: Arc<Shared>) -> Self {
        Self {
            store: Mutex::new(store),
            shared,
        }
    }

    /// The file, if it is on this Mac. The database gives no path to what macOS holds: it is in the folder, under the
    /// names the Finder shows.
    fn file(&self, lc: &LocalContent) -> Option<PathBuf> {
        let path = if lc.path.is_empty() {
            let store = self.store.lock().unwrap();
            rpc::shown_at(&store, &self.shared, &json!({"id": lc.id})).ok()?
        } else {
            PathBuf::from(&lc.path)
        };
        here(&path, lc.size).then_some(path)
    }
}

fn here(path: &Path, size: u64) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|f| f.is_file() && f.len() == size && !freed(&f))
}

/// Clones the file `from` of the folder into `to`, if its content is on this Mac, and is the one expected.
pub(crate) fn clone_here(from: &Path, to: &Path, size: u64, expected: &str) -> bool {
    let clone = || {
        #[cfg(target_os = "macos")]
        twake_index::sandbox::macos::never_download();
        here(from, size)
            && std::fs::copy(from, to).is_ok()
            && md5(to).is_ok_and(|md5| md5 == expected)
    };
    // In a thread of its own, for what it is not allowed to do.
    std::thread::scope(|s| s.spawn(clone).join().unwrap_or(false))
}

/// Has macOS look at the file `path`, which it may have lost sight of. macOS follows a file by an identifier. When a program
/// renames a file, then writes another one under the first name, the identifier goes to that one, and nothing makes macOS look
/// at the renamed file again: Twake would never have it.
pub(crate) fn notice(path: &Path) -> std::io::Result<()> {
    let f = std::fs::symlink_metadata(path)?;
    if !f.is_file() || followed(&f) {
        return Ok(());
    }
    // Any change will do, even to the dates it has already.
    let dates = FileTimes::new()
        .set_accessed(f.accessed()?)
        .set_modified(f.modified()?);
    File::open(path)?.set_times(dates)
}

impl Contents for FolderContents {
    fn candidates(&self, store: &Store) -> twake_index::Result<Vec<LocalContent>> {
        let mut all = store.local_contents()?;
        if self.shared.mountpoint.lock().unwrap().is_none() {
            all.retain(|lc| !lc.path.is_empty()); // the user has not allowed the folder yet
        }
        Ok(all)
    }

    fn present(&self, lc: &LocalContent) -> bool {
        self.file(lc).is_some()
    }

    fn locate(&self, lc: &LocalContent) -> Option<PathBuf> {
        let path = self.file(lc)?;
        // Another version may be there: changed by an application a moment ago, or not replaced yet by macOS.
        (!lc.path.is_empty() || md5(&path).is_ok_and(|md5| md5 == lc.md5)).then_some(path)
    }
}

/// The name and the size are there, not the content.
#[cfg(target_os = "macos")]
fn freed(known: &Metadata) -> bool {
    const SF_DATALESS: u32 = 0x4000_0000; // sys/stat.h
    std::os::macos::fs::MetadataExt::st_flags(known) & SF_DATALESS != 0
}

#[cfg(not(target_os = "macos"))]
fn freed(_: &Metadata) -> bool {
    false
}

/// macOS gave it an identifier.
#[cfg(target_os = "macos")]
fn followed(known: &Metadata) -> bool {
    const UF_TRACKED: u32 = 0x40; // sys/stat.h
    std::os::macos::fs::MetadataExt::st_flags(known) & UF_TRACKED != 0
}

#[cfg(not(target_os = "macos"))]
fn followed(_: &Metadata) -> bool {
    false
}

fn md5(path: &Path) -> std::io::Result<String> {
    let mut to = Md5Writer::new(sink());
    copy(
        &mut BufReader::with_capacity(1 << 18, File::open(path)?),
        &mut to,
    )?;
    Ok(to.finish().1)
}
