//! Local changes: `ReadDirectoryChangesW` on the whole sync root (recursive).
//!
//! The notified paths drive the engine's local scan (`Engine::scan_paths`): only the notified
//! entries are looked at, not the whole tree. A buffer overflow (the kernel lost notifications)
//! is reported as an empty batch: the engine then walks the whole tree (`Engine::scan_full`),
//! as it does at startup and, rarely, as a safety net.

use super::cf;
use std::path::Path;
use std::time::Duration;
use windows::Win32::Storage::FileSystem::*;
use windows::core::PCWSTR;

/// One notification: path relative to the root (`\`-separated, as given by the system), and
/// whether it left the tree (FILE_ACTION_REMOVED: deleted, or moved out of the sync root, e.g.
/// to the Recycle Bin).
pub struct Change {
    pub path: String,
    pub removed: bool,
}

/// Size of the notification buffer. The kernel keeps notifications between two calls in a
/// buffer of this size: 64 KiB overflowed with a few hundred changes at once (a long path
/// takes ~300 bytes); 1 MiB holds several thousand.
const BUF_BYTES: usize = 1024 * 1024;

/// Blocks forever, calling `signal(changes)` for every batch of changes (empty: notifications
/// were lost, rescan everything). The directory handle is opened again after an error (root
/// briefly unavailable), with an empty batch so nothing is missed meanwhile. Returns when
/// `signal` returns false.
pub fn watch(root: &Path, mut signal: impl FnMut(Vec<Change>) -> bool) {
    let mut first = true;
    loop {
        if !first {
            std::thread::sleep(Duration::from_secs(2));
            if !signal(Vec::new()) {
                return;
            }
        }
        first = false;
        let w = cf::wide_path(root);
        // SAFETY: valid path; the handle is closed by `cf::Handle`.
        let h = match unsafe {
            CreateFileW(
                PCWSTR(w.as_ptr()),
                FILE_LIST_DIRECTORY.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                None,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                None,
            )
        } {
            Ok(h) => cf::Handle(h),
            Err(e) => {
                tracing::error!("watcher: cannot open {}: {e}", root.display());
                continue;
            }
        };
        // DWORD-aligned buffer.
        let mut buf = vec![0u64; BUF_BYTES / 8];
        loop {
            let mut len = 0u32;
            // SAFETY: synchronous call on a directory handle, buffer valid for its length.
            let r = unsafe {
                ReadDirectoryChangesW(
                    h.0,
                    buf.as_mut_ptr() as *mut _,
                    (buf.len() * 8) as u32,
                    true,
                    FILE_NOTIFY_CHANGE_FILE_NAME
                        | FILE_NOTIFY_CHANGE_DIR_NAME
                        | FILE_NOTIFY_CHANGE_SIZE
                        | FILE_NOTIFY_CHANGE_LAST_WRITE
                        | FILE_NOTIFY_CHANGE_ATTRIBUTES
                        | FILE_NOTIFY_CHANGE_CREATION,
                    Some(&mut len),
                    None,
                    None,
                )
            };
            if let Err(e) = r {
                tracing::error!("watcher: {e}; opening the root again");
                break;
            }
            let mut paths = Vec::new();
            if len > 0 {
                let bytes = buf.as_ptr() as *const u8;
                let mut off = 0usize;
                loop {
                    // SAFETY: the kernel wrote a chain of FILE_NOTIFY_INFORMATION records.
                    let info = unsafe { &*(bytes.add(off) as *const FILE_NOTIFY_INFORMATION) };
                    let n = info.FileNameLength as usize / 2;
                    // SAFETY: FileName holds FileNameLength bytes of UTF-16.
                    let name = unsafe { std::slice::from_raw_parts(info.FileName.as_ptr(), n) };
                    paths.push(Change {
                        path: String::from_utf16_lossy(name),
                        removed: info.Action == FILE_ACTION_REMOVED,
                    });
                    if info.NextEntryOffset == 0 {
                        break;
                    }
                    off += info.NextEntryOffset as usize;
                }
            } else {
                tracing::warn!("watcher: notification buffer overflow, full scan");
            }
            if !signal(paths) {
                return;
            }
        }
    }
}
