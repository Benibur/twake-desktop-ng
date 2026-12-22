//! Local change signal: `ReadDirectoryChangesW` on the whole sync root (recursive).
//!
//! Used as a signal only ("something changed, rescan"): the scan compares the disk with
//! the local base, so a lost notification (buffer overflow) costs nothing but latency,
//! and the periodic cycle covers it anyway.

use super::cf;
use std::path::Path;
use windows::Win32::Storage::FileSystem::*;
use windows::core::PCWSTR;

/// One notification: path relative to the root, and whether it left the tree
/// (FILE_ACTION_REMOVED: deleted, or moved out of the sync root, e.g. to the Recycle Bin).
pub struct Change {
    pub path: String,
    pub removed: bool,
}

/// Blocks forever, calling `signal(changes)` for every batch of changes (empty on overflow).
/// Returns when `signal` returns false or the root disappears.
pub fn watch(root: &Path, mut signal: impl FnMut(Vec<Change>) -> bool) {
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
        Err(e) => return tracing::error!("watcher: cannot open {}: {e}", root.display()),
    };
    // DWORD-aligned buffer.
    let mut buf = vec![0u64; 64 * 1024 / 8];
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
                    | FILE_NOTIFY_CHANGE_ATTRIBUTES,
                Some(&mut len),
                None,
                None,
            )
        };
        if let Err(e) = r {
            tracing::error!("watcher stopped: {e}");
            return;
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
        }
        if !signal(paths) {
            return;
        }
    }
}
