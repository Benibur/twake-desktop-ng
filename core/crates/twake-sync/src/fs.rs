//! FUSE 3 filesystem over the SQLite store.
//!
//! - lookup / getattr / readdir are answered from SQLite only (visible state of the
//!   three-state model): the tree stays browsable offline.
//! - read: the visible content is the local edit (pending folder) if any, else the cached
//!   server content, else it is downloaded on first read (md5 checked). Offline and not on
//!   the device → EIO at once (the network watcher knows), plus an `offline_read` JSON event
//!   in the activity log (for the UI notification).
//! - extended attributes: `user.twake.state` = online | cached | pinned | pending | syncing |
//!   conflict, plus `user.twake.id`, `user.twake.rev` (debugging).
//! - write path: create / open for writing / write / truncate go to a work file in the
//!   **pending folder** (never evicted); on `release` the new content is recorded and an
//!   upload is queued. Once uploaded, the file moves into the cache.
//! - tree operations: mkdir, rename/move, unlink/rmdir (to the Twake trash) are applied to
//!   SQLite at once and queued. Deletions are held briefly so that `rm -r` (children first,
//!   then the folder) collapses into **one** trash of the folder.
//!   A rename onto an existing file ("atomic save") uploads the content as a new version of
//!   the target (same server id, `If-Match`).
//! - read-only shared folders and drives (and the "Drives partagés" folder): EACCES on any
//!   change.
//! - a shared drive shown inside another drive or a shared folder (P50, `twake_core::nested`)
//!   has a symbolic link in "Drives partagés" (relative target, inode = target's inode with
//!   [`LINK_INO_FLAG`]): synthesized from `drive_links`, never a row, never sent, not removable.

use crate::engine::Shared;
use fuser::{
    Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, LockOwner,
    OpenFlags, ReplyAttr, ReplyData, ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyXattr,
    Request,
};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};
use twake_core::api::Client;
use twake_core::cache::ContentCache;
use twake_core::nested::LINK_INO_FLAG;
use twake_core::store::{Node, Store};
use twake_core::util::Md5Writer;
use twake_core::{Error, ROOT_DIR_ID, SHARED_DRIVES_DIR_ID};

/// Default validity of entries and attributes in the kernel cache. Changes made outside
/// the kernel are pushed by notifications ([`crate::kcache`]); without them (`--no-kernel-inval`)
/// a remote change may stay invisible this long.
pub const TTL: Duration = Duration::from_secs(5);
pub const XATTR_STATE: &str = "user.twake.state";
const XATTR_ID: &str = "user.twake.id";
const XATTR_REV: &str = "user.twake.rev";
/// Deletions are held this long (and pushed back by every new deletion) so that `rm -r`
/// collapses into a single trash of the folder.
pub const TRASH_HOLD_S: f64 = 1.5;

struct Handle {
    ino: u64,
    file: Mutex<Option<Arc<File>>>,
    write: Option<WriteState>,
}

/// State of a handle opened for writing.
struct WriteState {
    path: PathBuf,
    dirty: std::sync::atomic::AtomicBool,
    /// The work file was committed (queued for upload) at least once: an op references it, never delete it here.
    committed: std::sync::atomic::AtomicBool,
    /// Server revision the edit is based on (If-Match); None for a new file.
    base_rev: Option<String>,
}

pub struct TwakeFs {
    store: Mutex<Store>,
    client: Option<Arc<Client>>,
    cache: Arc<ContentCache>,
    /// Pending folder: local contents not yet uploaded (never evicted).
    pending_dir: PathBuf,
    uid: u32,
    gid: u32,
    handles: Mutex<HashMap<u64, Arc<Handle>>>,
    /// Listing of each open directory (`opendir` handle), taken at its first `readdir` (offset
    /// 0, also after a `rewinddir`): the kernel reads a directory in chunks of about 100 entries,
    /// and reading the children again for each chunk made a folder of 10 000 items quadratic
    /// (`ls -R` of 110 000 items: 9 to 12 s instead of about 2).
    dir_listings: Mutex<HashMap<u64, Arc<Vec<DirEntry>>>>,
    next_fh: AtomicU64,
    shared: Arc<Shared>,
    /// Entry/attribute validity given to the kernel.
    pub ttl: Duration,
}

/// One `readdir` entry: inode, type, local name.
type DirEntry = (u64, FileType, String);

fn errno_of(e: &Error) -> Errno {
    match e {
        Error::NotFound(_) => Errno::ENOENT,
        // Disk full (pending folder, cache or database): applications can say so.
        e if e.is_disk_full() => Errno::from_i32(libc::ENOSPC),
        _ => Errno::EIO,
    }
}

impl TwakeFs {
    pub fn new(
        store: Store,
        client: Option<Arc<Client>>,
        cache: Arc<ContentCache>,
        pending_dir: PathBuf,
        shared: Arc<Shared>,
    ) -> Self {
        // SAFETY: getuid/getgid cannot fail.
        let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
        let _ = std::fs::create_dir_all(&pending_dir);
        Self {
            store: Mutex::new(store),
            client,
            cache,
            pending_dir,
            uid,
            gid,
            handles: Mutex::new(HashMap::new()),
            dir_listings: Mutex::new(HashMap::new()),
            next_fh: AtomicU64::new(1),
            shared,
            ttl: TTL,
        }
    }

    fn work_path(&self, ino: u64, fh: u64) -> PathBuf {
        self.pending_dir
            .join(format!("{ino}-{fh}-{}", std::process::id()))
    }

    /// EACCES when the node (or its folder) is read-only for this account.
    fn check_writable(&self, node: &Node) -> Result<(), Errno> {
        match self.store.lock().unwrap().is_read_only(node) {
            Ok(false) => Ok(()),
            Ok(true) => {
                tracing::warn!(name = %node.name, "read-only (shared folder or drive): change refused");
                Err(Errno::EACCES)
            }
            Err(e) => Err(Self::store_err("read-only check", e)),
        }
    }

    /// Creates the work file of a write handle: a copy of the current content, or empty.
    fn prepare_write(
        &self,
        node: &Node,
        fh: u64,
        truncate: bool,
    ) -> Result<(File, PathBuf), Error> {
        let path = self.work_path(node.ino, fh);
        if !truncate && node.size > 0 {
            let mut src = self.open_content(node)?;
            let mut dst = File::create(&path)?;
            std::io::copy(&mut src, &mut dst)?;
        }
        let f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(truncate)
            .open(&path)?;
        Ok((f, path))
    }

    fn new_handle(&self, ino: u64, file: Option<File>, write: Option<WriteState>) -> u64 {
        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        let h = Handle {
            ino,
            file: Mutex::new(file.map(Arc::new)),
            write,
        };
        self.handles.lock().unwrap().insert(fh, Arc::new(h));
        fh
    }

    /// Size of the content being written to `ino` through an open handle, if any.
    fn open_write_size(&self, ino: u64) -> Option<u64> {
        let handles = self.handles.lock().unwrap();
        handles
            .values()
            .filter(|h| h.ino == ino && h.write.is_some())
            .find_map(|h| {
                h.file
                    .lock()
                    .unwrap()
                    .as_ref()
                    .and_then(|f| f.metadata().ok())
                    .map(|m| m.len())
            })
    }

    /// Records the content of a closed write handle and queues its upload.
    fn commit(&self, ino: u64, w: &WriteState) -> Result<(), Error> {
        let mut f = File::open(&w.path)?;
        let mut hw = Md5Writer::new(std::io::sink());
        std::io::copy(&mut f, &mut hw)?;
        let size = hw.written;
        let (_, md5) = hw.finish();
        let path = w.path.to_string_lossy().into_owned();
        let old_op = {
            let mut store = self.store.lock().unwrap();
            store.set_local_content(ino, size, &md5)?;
            let node = store
                .node_by_ino(ino)?
                .ok_or_else(|| Error::NotFound(format!("ino {ino}")))?;
            let old = store.enqueue_upload(ino, w.base_rev.as_deref(), &path, &md5, size)?;
            tracing::info!(ino, id = %node.id, name = %node.name, bytes = size, "local change queued for upload");
            old
        };
        if let Some(old) = old_op {
            self.discard(&old);
        }
        self.shared.wake_local();
        Ok(())
    }

    /// Deletes a superseded pending file, unless still used by a handle or an op.
    fn discard(&self, path: &str) {
        if path.is_empty() || self.path_in_use(path) {
            return;
        }
        if self
            .store
            .lock()
            .unwrap()
            .path_referenced(path)
            .unwrap_or(true)
        {
            return;
        }
        let _ = std::fs::remove_file(path);
    }

    /// Entries of directory `ino` for `readdir`: ".", "..", then the visible children by name.
    fn list_dir(&self, ino: INodeNo) -> Result<Vec<DirEntry>, Errno> {
        let dir = match self.node(ino) {
            Ok(n) if n.is_dir() => n,
            Ok(_) => return Err(Errno::ENOTDIR),
            Err(e) => return Err(e),
        };
        let store = self.store.lock().unwrap();
        let parent_ino = match dir.parent_id.as_deref() {
            Some(pid) if dir.id != ROOT_DIR_ID => store
                .node_by_id(pid)
                .ok()
                .flatten()
                .map(|p| p.ino)
                .unwrap_or(1),
            _ => 1,
        };
        let children = store.children(&dir.id).map_err(|e| {
            tracing::error!("readdir: {e}");
            Errno::EIO
        })?;
        drop(store);
        let mut entries: Vec<DirEntry> = Vec::with_capacity(children.len() + 2);
        entries.push((dir.ino, FileType::Directory, ".".into()));
        entries.push((parent_ino, FileType::Directory, "..".into()));
        entries.extend(children.into_iter().map(|c| {
            let t = if c.is_dir() {
                FileType::Directory
            } else {
                FileType::RegularFile
            };
            let name = twake_core::names::local_name(&c.name).into_owned();
            (c.ino, t, name)
        }));
        if dir.id == SHARED_DRIVES_DIR_ID {
            let mut links: Vec<DirEntry> = self
                .links()
                .into_iter()
                .map(|(ino, name, _)| (ino, FileType::Symlink, name))
                .collect();
            entries.append(&mut links);
            entries[2..].sort_by(|a, b| a.2.cmp(&b.2));
        }
        Ok(entries)
    }

    /// Links of « Drives partagés » to nested drives (P50) whose target is visible:
    /// (inode, name, target path relative to « Drives partagés »).
    fn links(&self) -> Vec<(u64, String, String)> {
        let store = self.store.lock().unwrap();
        let Ok(links) = store.drive_links() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for l in links {
            let Ok(Some(t)) = store.node_by_id(&l.target_id) else {
                continue;
            };
            if store.link_target_path(&l).ok().flatten().is_none() {
                continue;
            }
            let Ok(mut chain) = store.ancestors(&t) else {
                continue;
            };
            chain.reverse();
            chain.push(t.clone());
            let parts: Vec<String> = chain
                .iter()
                .map(|n| twake_core::names::local_name(&n.name).into_owned())
                .collect();
            // Relative, so that the link also works through another mount point or a copy.
            let rel = if chain.first().map(|n| n.id.as_str()) == Some(SHARED_DRIVES_DIR_ID) {
                parts[1..].join("/")
            } else {
                format!("../{}", parts.join("/"))
            };
            out.push((LINK_INO_FLAG | t.ino, l.name, rel));
        }
        out
    }

    fn link_by_ino(&self, ino: u64) -> Option<(u64, String, String)> {
        if ino & LINK_INO_FLAG == 0 {
            return None;
        }
        self.links().into_iter().find(|l| l.0 == ino)
    }

    fn link_by_name(&self, parent_id: &str, name: &str) -> Option<(u64, String, String)> {
        if parent_id != SHARED_DRIVES_DIR_ID {
            return None;
        }
        self.links().into_iter().find(|l| l.1 == name)
    }

    fn link_attr(&self, ino: u64, target: &str) -> FileAttr {
        let t = UNIX_EPOCH;
        FileAttr {
            ino: INodeNo(ino),
            size: target.len() as u64,
            blocks: 0,
            atime: t,
            mtime: t,
            ctime: t,
            crtime: t,
            kind: FileType::Symlink,
            perm: 0o777,
            nlink: 1,
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            flags: 0,
            blksize: 4096,
        }
    }

    fn node(&self, ino: INodeNo) -> Result<Node, Errno> {
        match self.store.lock().unwrap().node_by_ino(u64::from(ino)) {
            Ok(Some(n)) => Ok(n),
            Ok(None) => Err(Errno::ENOENT),
            Err(e) => {
                tracing::error!("store error: {e}");
                Err(Errno::EIO)
            }
        }
    }

    fn attr(&self, n: &Node) -> FileAttr {
        let t = UNIX_EPOCH + Duration::from_secs(n.mtime.max(0) as u64);
        let (kind, perm, nlink) = if n.is_dir() {
            (FileType::Directory, 0o755, 2)
        } else {
            (
                FileType::RegularFile,
                if n.executable { 0o755 } else { 0o644 },
                1,
            )
        };
        FileAttr {
            ino: INodeNo(n.ino),
            size: if n.is_dir() { 0 } else { n.size },
            // Report real blocks so that tools do not take online-only files for sparse ones.
            blocks: if n.is_dir() { 0 } else { n.size.div_ceil(512) },
            atime: t,
            mtime: t,
            ctime: t,
            crtime: t,
            kind,
            perm,
            nlink,
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            flags: 0,
            blksize: 4096,
        }
    }

    /// Opens the visible content of `node`: local edit, cache, or download.
    fn open_content(&self, node: &Node) -> Result<File, Error> {
        if node.size == 0 {
            return Ok(File::open("/dev/null")?); // nothing to download
        }
        if let Some(f) = self.local_file(node)? {
            return Ok(f);
        }
        if node.local_content || node.is_tmp() {
            return Err(Error::Other(format!(
                "local content of {} not found in the pending folder",
                node.name
            )));
        }
        let lock = self.cache.lock_for(&node.id);
        let _guard = lock.lock().unwrap();
        // Another reader may have downloaded it while we waited.
        if let Some(f) = self.local_file(node)? {
            return Ok(f);
        }
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| Error::Network("no credentials: offline-only mount".into()))?;
        if self.shared.net.recently_offline() {
            return Err(Error::Network("offline".into()));
        }
        let t0 = std::time::Instant::now();
        let entry = match self.cache.download(client, node) {
            Ok(e) => e,
            Err(Error::Integrity { expected, actual }) => {
                // Changed on the server since the last pull (BUG-FUZZ-2): the reader gets the new
                // version once a pull has brought its metadata (size, md5), not an I/O error.
                tracing::info!(id = %node.id, name = %node.name, %expected, %actual,
                    "changed on the server since the last pull: pulling, then downloading again");
                match self.refreshed(node) {
                    Some(fresh) => {
                        let e = self.cache.download(client, &fresh).inspect_err(|e| {
                            if e.is_network() {
                                self.shared.net.set_offline();
                            }
                        })?;
                        // The kernel may still hold the old size: this read stops there, the
                        // next one asks for the attributes again and gets the rest.
                        self.shared.kernel.invalidate_attrs(node.ino);
                        e
                    }
                    None => return Err(Error::Integrity { expected, actual }),
                }
            }
            Err(e) => {
                if e.is_network() {
                    self.shared.net.set_offline();
                }
                return Err(e);
            }
        };
        tracing::info!(
            id = %node.id, name = %node.name, bytes = entry.size,
            ms = t0.elapsed().as_millis() as u64, "downloaded on demand"
        );
        let f = File::open(&entry.path)?; // opened before eviction may run
        {
            let store = self.store.lock().unwrap();
            if let Some(old) = store.cache_put(&entry)? {
                let _ = std::fs::remove_file(old);
            }
            let limit = store.cache_limit()?;
            self.cache.evict(&store, limit)?;
        }
        Ok(f)
    }

    /// Wakes the engine up (pull) and waits, 10 s at most, for the server metadata of `node` to
    /// change; returns the refreshed node (a file whose content is to be downloaded), or None.
    fn refreshed(&self, node: &Node) -> Option<Node> {
        self.shared.wake(crate::engine::Wake::Api);
        let t0 = std::time::Instant::now();
        while t0.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(100));
            let n = self
                .store
                .lock()
                .unwrap()
                .node_by_ino(node.ino)
                .ok()
                .flatten()?;
            if n.rev != node.rev || n.remote.md5 != node.remote.md5 {
                return (!n.is_dir() && !n.local_content && n.size > 0).then_some(n);
            }
        }
        None
    }

    /// Content already on the device: pending local edit, or valid cached server content.
    fn local_file(&self, node: &Node) -> Result<Option<File>, Error> {
        let path = self.store.lock().unwrap().local_content_path(node)?;
        match path {
            Some(p) => match File::open(&p) {
                Ok(f) => {
                    let _ = self.store.lock().unwrap().cache_touch(&node.id);
                    Ok(Some(f))
                }
                Err(_) => Ok(None), // removed behind our back: re-download
            },
            None => Ok(None),
        }
    }

    fn store_err(what: &str, e: Error) -> Errno {
        tracing::error!("{what}: {e}");
        errno_of(&e)
    }

    /// Offline read of a file that is not on the device: EIO + JSON event for the UI.
    fn offline_read(&self, node: &Node, e: &Error) {
        let store = self.store.lock().unwrap();
        let path = store.path_of(node).unwrap_or_else(|_| node.name.clone());
        tracing::warn!(path = %path, "offline: not downloaded, read refused ({e})");
        let _ = store.log_activity(
            "offline_read",
            serde_json::json!({"path": path, "id": node.id, "size": node.size,
                "message": "Fichier non disponible hors ligne"}),
        );
    }

    /// unlink (`dir == false`) or rmdir (`dir == true`) of `name` in `parent`.
    fn remove(&self, parent: INodeNo, name: &OsStr, dir: bool) -> Result<(), Errno> {
        let name = name.to_str().ok_or(Errno::ENOENT)?;
        let p = self.node(parent)?;
        let found = self
            .store
            .lock()
            .unwrap()
            .lookup_child(&p.id, name)
            .map_err(|e| Self::store_err("remove", e))?;
        let Some(n) = found else {
            // A link of « Drives partagés » (P50) cannot be removed.
            return Err(if self.link_by_name(&p.id, name).is_some() {
                Errno::EACCES
            } else {
                Errno::ENOENT
            });
        };
        self.check_writable(&n)?;
        if p.id == SHARED_DRIVES_DIR_ID {
            return Err(Errno::EACCES); // a drive root cannot be deleted by a member
        }
        let obsolete = {
            let mut store = self.store.lock().unwrap();
            if dir && !n.is_dir() {
                return Err(Errno::ENOTDIR);
            }
            if !dir && n.is_dir() {
                return Err(Errno::EISDIR);
            }
            if dir
                && !store
                    .children(&n.id)
                    .map_err(|e| Self::store_err("rmdir", e))?
                    .is_empty()
            {
                return Err(Errno::ENOTEMPTY);
            }
            let obsolete = store
                .local_trash(n.ino, TRASH_HOLD_S, false)
                .map_err(|e| Self::store_err("trash", e))?;
            tracing::info!(name, id = %n.id, "deleted locally (to the Twake trash)");
            obsolete
        };
        for path in obsolete {
            self.discard(&path);
        }
        self.shared.wake_local();
        Ok(())
    }

    /// True if an open write handle still uses this work file.
    fn path_in_use(&self, path: &str) -> bool {
        self.handles.lock().unwrap().values().any(|h| {
            h.write
                .as_ref()
                .is_some_and(|w| w.path.to_str() == Some(path))
        })
    }

    fn do_rename(
        &self,
        parent: INodeNo,
        name: &OsStr,
        newparent: INodeNo,
        newname: &OsStr,
        flags: u32,
    ) -> Result<(), Errno> {
        if flags & libc::RENAME_EXCHANGE != 0 {
            return Err(Errno::EINVAL); // not supported
        }
        let name = name.to_str().ok_or(Errno::ENOENT)?;
        let kname = valid_name(newname).ok_or(Errno::EINVAL)?;
        let newname = &*twake_core::names::nfc(kname);
        let p = self.node(parent)?;
        let np = self.node(newparent)?;
        if !np.is_dir() {
            return Err(Errno::ENOTDIR);
        }
        if p.id == SHARED_DRIVES_DIR_ID || np.id == SHARED_DRIVES_DIR_ID {
            return Err(Errno::EACCES); // drive roots and links (P50) stay where they are
        }
        let (src, dst, crossing) = {
            let store = self.store.lock().unwrap();
            let src = store
                .lookup_child(&p.id, name)
                .map_err(|e| Self::store_err("rename", e))?
                .ok_or(Errno::ENOENT)?;
            let dst = store
                .lookup_child(&np.id, newname)
                .map_err(|e| Self::store_err("rename", e))?;
            let zone = |id: &str| {
                store
                    .drive_zone(id)
                    .map(|z| z.map(|z| z.sharing_id))
                    .map_err(|e| Self::store_err("rename", e))
            };
            let crossing = zone(&p.id)? != zone(&np.id)?;
            (src, dst, crossing)
        };
        self.check_writable(&src)?;
        self.check_writable(&np)?;
        if p.id == SHARED_DRIVES_DIR_ID || np.id == SHARED_DRIVES_DIR_ID {
            return Err(Errno::EACCES);
        }
        // A name Linux shows as a substitute (server name with '/', too long…) keeps its
        // server name when only moved.
        let newname = if twake_core::names::local_name(&src.name) == newname {
            src.name.clone()
        } else {
            newname.to_owned()
        };
        let newname = newname.as_str();
        if crossing && dst.as_ref().is_some_and(|d| d.ino != src.ino) {
            // Replacing an item across a drive boundary: `mv` copies then deletes.
            tracing::info!(name, "rename-over across shared drives: EXDEV");
            return Err(Errno::EXDEV);
        }
        let Some(dst) = dst else {
            // Plain rename and/or move (across a drive boundary too: the op is sent through
            // POST /sharings/drives/move, the item keeps its inode here).
            self.store
                .lock()
                .unwrap()
                .local_move(src.ino, &np.id, newname)
                .map_err(|e| Self::store_err("rename", e))?;
            tracing::info!(from = name, to = newname, id = %src.id, crossing, "renamed/moved locally");
            self.shared.kernel.renamed(src.ino, np.ino, kname);
            let moved = self.store.lock().unwrap().node_by_ino(src.ino);
            if let Ok(Some(n)) = moved {
                self.name_warnings(&n);
            }
            self.shared.wake_local();
            return Ok(());
        };
        if dst.ino == src.ino {
            if newname != src.name {
                // Same item under an equivalent name (NFC/NFD): kept as is.
                self.shared.kernel.renamed(src.ino, np.ino, kname);
            }
            return Ok(());
        }
        if flags & libc::RENAME_NOREPLACE != 0 {
            return Err(Errno::EEXIST);
        }
        match (src.is_dir(), dst.is_dir()) {
            (true, false) => return Err(Errno::ENOTDIR),
            (false, true) => return Err(Errno::EISDIR),
            (true, true) => {
                // Directory over an empty directory: trash the target, then move.
                let mut store = self.store.lock().unwrap();
                if !store
                    .children(&dst.id)
                    .map_err(|e| Self::store_err("rename", e))?
                    .is_empty()
                {
                    return Err(Errno::ENOTEMPTY);
                }
                store
                    .local_trash(dst.ino, 0.0, false)
                    .map_err(|e| Self::store_err("rename", e))?;
                store
                    .local_move(src.ino, &np.id, newname)
                    .map_err(|e| Self::store_err("rename", e))?;
                drop(store);
                self.shared.wake_local();
                return Ok(());
            }
            (false, false) => {}
        }
        // File over file: "atomic save". The source content becomes a new version of the
        // target. If no upload of the source is pending, its content must be at hand
        // (cached, or downloaded now: fails offline for a never-downloaded file).
        let pending = self
            .store
            .lock()
            .unwrap()
            .pending_upload(src.ino)
            .map_err(|e| Self::store_err("rename", e))?;
        let content = if pending.is_some() {
            None
        } else {
            let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
            let path = self.work_path(src.ino, fh);
            let copied = (|| -> Result<(String, u64), Error> {
                let mut from = self.open_content(&src)?;
                let mut to = Md5Writer::new(File::create(&path)?);
                std::io::copy(&mut from, &mut to)?;
                let size = to.written;
                Ok((to.finish().1, size))
            })();
            match copied {
                Ok((md5, size)) => Some((path.to_string_lossy().into_owned(), md5, size)),
                Err(e) => {
                    let _ = std::fs::remove_file(&path);
                    tracing::warn!(name, "rename-over: source content unavailable ({e})");
                    return Err(errno_of(&e));
                }
            }
        };
        let obsolete = self
            .store
            .lock()
            .unwrap()
            .replace_target(
                src.ino,
                dst.ino,
                content
                    .as_ref()
                    .map(|(p, m, s)| (p.as_str(), m.as_str(), *s)),
            )
            .map_err(|e| Self::store_err("rename-over", e))?;
        for path in obsolete {
            self.discard(&path);
        }
        tracing::info!(from = name, to = newname, target = %dst.id, "rename-over: new version of the target queued");
        self.shared.wake_local();
        Ok(())
    }

    /// Cross-OS name warnings (activity `name_warning`) for an item created or renamed here:
    /// invalid on Windows, or differs from a sibling only by case / normalization.
    fn name_warnings(&self, node: &Node) {
        let Some(parent) = node.parent_id.as_deref() else {
            return;
        };
        let store = self.store.lock().unwrap();
        let mut reasons: Vec<&str> = Vec::new();
        if !twake_core::names::valid_windows_name(&node.name) {
            reasons.push("windows");
        }
        let clash = store.case_siblings(parent, &node.name).unwrap_or_default();
        if !clash.is_empty() {
            reasons.push("case");
        }
        if reasons.is_empty() {
            return;
        }
        let path = store.path_of(node).unwrap_or_else(|_| node.name.clone());
        tracing::info!(path = %path, ?reasons, "name kept, but not portable to Windows/macOS");
        let _ = store.log_activity(
            "name_warning",
            serde_json::json!({"path": path, "name": node.name, "reasons": reasons,
                "clashes_with": clash}),
        );
    }

    /// Sync state of a node (`user.twake.state`, see [`item_state`]).
    fn state_of(&self, node: &Node) -> Result<&'static str, Error> {
        item_state(&self.store.lock().unwrap(), &self.shared, node)
    }

    fn xattr_value(&self, node: &Node, name: &str) -> Result<Option<Vec<u8>>, Errno> {
        Ok(match name {
            XATTR_STATE => Some(
                self.state_of(node)
                    .map_err(|_| Errno::EIO)?
                    .as_bytes()
                    .to_vec(),
            ),
            XATTR_ID => Some(node.id.as_bytes().to_vec()),
            XATTR_REV => Some(node.rev.as_bytes().to_vec()),
            _ => None,
        })
    }
}

/// Sync state of a node, by priority: conflict > syncing > pending > pinned > cached > online
/// (`user.twake.state` of the mount, `state` of the `item.info` RPC).
pub fn item_state(store: &Store, shared: &Shared, node: &Node) -> Result<&'static str, Error> {
    if store.in_open_conflict(node.ino)? {
        return Ok("conflict");
    }
    if shared.inflight.lock().unwrap().contains(&node.ino) {
        return Ok("syncing");
    }
    if node.is_tmp() || node.local_content || node.local_moved || store.has_pending_ops(node.ino)? {
        return Ok("pending");
    }
    let pinned = store.is_pinned(node)?;
    if node.is_dir() {
        return Ok(if pinned { "pinned" } else { "online" });
    }
    // An empty file has no content to download: always available.
    let present = node.size == 0
        || store
            .cache_valid_for(node)?
            .is_some_and(|e| Path::new(&e.path).exists());
    Ok(match (present, pinned) {
        (true, true) => "pinned",
        (true, false) => "cached",
        (false, _) => "online",
    })
}

/// Name accepted by the server (no '/', NUL, CR, LF; not "." or "..").
fn valid_name(name: &OsStr) -> Option<&str> {
    let s = name.to_str()?;
    (!s.is_empty() && s != "." && s != ".." && !s.contains(['/', '\0', '\n', '\r'])).then_some(s)
}

fn base_rev_of(n: &Node) -> Option<String> {
    (!n.is_tmp()).then(|| {
        n.base
            .as_ref()
            .map(|b| b.rev.clone())
            .unwrap_or(n.rev.clone())
    })
}

fn reply_xattr(reply: ReplyXattr, size: u32, data: &[u8]) {
    if size == 0 {
        reply.size(data.len() as u32);
    } else if (size as usize) < data.len() {
        reply.error(Errno::from_i32(libc::ERANGE));
    } else {
        reply.data(data);
    }
}

impl Filesystem for TwakeFs {
    fn init(&mut self, _req: &Request, config: &mut fuser::KernelConfig) -> std::io::Result<()> {
        // O_TRUNC passed to open(): otherwise the kernel opens without it (we would copy, or
        // download, the old content) and truncates afterwards. With it, overwriting a file
        // that was never downloaded works offline.
        if let Err(refused) = config.add_capabilities(fuser::InitFlags::FUSE_ATOMIC_O_TRUNC) {
            tracing::warn!("kernel refused FUSE_ATOMIC_O_TRUNC ({refused:?})");
        }
        Ok(())
    }

    fn lookup(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        let Some(name) = name.to_str() else {
            return reply.error(Errno::ENOENT);
        };
        let p = match self.node(parent) {
            Ok(p) => p,
            Err(e) => return reply.error(e),
        };
        let found = self.store.lock().unwrap().lookup_child(&p.id, name);
        match found {
            Ok(Some(n)) => {
                self.shared.kernel.remember(n.ino, p.ino, name);
                reply.entry(&self.ttl, &self.attr(&n), Generation(0))
            }
            Ok(None) => match self.link_by_name(&p.id, name) {
                Some((ino, _, target)) => {
                    self.shared.kernel.remember(ino, p.ino, name);
                    reply.entry(&self.ttl, &self.link_attr(ino, &target), Generation(0))
                }
                None => reply.error(Errno::ENOENT),
            },
            Err(e) => {
                tracing::error!("lookup: {e}");
                reply.error(Errno::EIO)
            }
        }
    }

    fn forget(&self, _req: &Request, ino: INodeNo, nlookup: u64) {
        self.shared.kernel.forget(u64::from(ino), nlookup);
    }

    fn getattr(&self, _req: &Request, ino: INodeNo, _fh: Option<FileHandle>, reply: ReplyAttr) {
        if u64::from(ino) & LINK_INO_FLAG != 0 {
            return match self.link_by_ino(u64::from(ino)) {
                Some((ino, _, target)) => reply.attr(&self.ttl, &self.link_attr(ino, &target)),
                None => reply.error(Errno::ENOENT),
            };
        }
        match self.node(ino) {
            Ok(n) => {
                let mut a = self.attr(&n);
                if let Some(size) = self.open_write_size(n.ino) {
                    a.size = size;
                    a.blocks = size.div_ceil(512);
                }
                reply.attr(&self.ttl, &a)
            }
            Err(e) => reply.error(e),
        }
    }

    fn setattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        mode: Option<u32>,
        _uid: Option<u32>,
        _gid: Option<u32>,
        size: Option<u64>,
        _atime: Option<fuser::TimeOrNow>,
        _mtime: Option<fuser::TimeOrNow>,
        _ctime: Option<std::time::SystemTime>,
        fh: Option<FileHandle>,
        _crtime: Option<std::time::SystemTime>,
        _chgtime: Option<std::time::SystemTime>,
        _bkuptime: Option<std::time::SystemTime>,
        _flags: Option<fuser::BsdFileFlags>,
        _kill_suid_gid: bool,
        reply: ReplyAttr,
    ) {
        // Owners, times and other mode bits are not synchronized: accepted and ignored. The
        // executable bit of a file is (`executable` on the server, BUG-EDGE-1).
        let node = match self.node(ino) {
            Ok(n) => n,
            Err(e) => return reply.error(e),
        };
        if let Some(mode) = mode
            && !node.is_dir()
            && (mode & 0o111 != 0) != node.executable
        {
            if let Err(e) = self.check_writable(&node) {
                return reply.error(e);
            }
            let r = self
                .store
                .lock()
                .unwrap()
                .set_local_executable(node.ino, mode & 0o111 != 0);
            match r {
                Ok(()) => {
                    tracing::info!(name = %node.name, executable = mode & 0o111 != 0, "chmod queued");
                    self.shared.wake_local();
                }
                Err(e) => return reply.error(Self::store_err("chmod", e)),
            }
        }
        if let Some(size) = size {
            if node.is_dir() {
                return reply.error(Errno::EISDIR);
            }
            if let Err(e) = self.check_writable(&node) {
                return reply.error(e);
            }
            let handle = fh.and_then(|fh| self.handles.lock().unwrap().get(&fh.0).cloned());
            let result = match handle.as_ref().filter(|h| h.write.is_some()) {
                Some(h) => {
                    let f = h.file.lock().unwrap().clone();
                    match f.map(|f| f.set_len(size)) {
                        Some(Ok(())) => {
                            h.write
                                .as_ref()
                                .unwrap()
                                .dirty
                                .store(true, Ordering::Relaxed);
                            Ok(())
                        }
                        Some(Err(e)) => Err(Error::Io(e)),
                        None => Err(Error::Other("no work file".into())),
                    }
                }
                // truncate(2) on a path: edit and commit at once.
                None => {
                    let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
                    self.prepare_write(&node, fh, size == 0)
                        .and_then(|(f, path)| {
                            f.set_len(size)?;
                            let w = WriteState {
                                path,
                                dirty: true.into(),
                                committed: false.into(),
                                base_rev: base_rev_of(&node),
                            };
                            self.commit(node.ino, &w)
                        })
                }
            };
            if let Err(e) = result {
                tracing::error!(name = %node.name, "truncate failed: {e}");
                return reply.error(errno_of(&e));
            }
        }
        let node = match self.node(ino) {
            Ok(n) => n,
            Err(e) => return reply.error(e),
        };
        let mut a = self.attr(&node);
        if let Some(size) = self.open_write_size(node.ino) {
            a.size = size;
        }
        reply.attr(&self.ttl, &a);
    }

    fn create(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        _mode: u32,
        _umask: u32,
        _flags: i32,
        _kill_suid_gid: bool,
        _owner: fuser::Owner,
        reply: fuser::ReplyCreate,
    ) {
        let Some(name) = valid_name(name) else {
            return reply.error(Errno::EINVAL);
        };
        let p = match self.node(parent) {
            Ok(p) if p.is_dir() => p,
            Ok(_) => return reply.error(Errno::ENOTDIR),
            Err(e) => return reply.error(e),
        };
        if let Err(e) = self.check_writable(&p) {
            return reply.error(e);
        }
        let kname = name;
        let name = &*twake_core::names::nfc(name);
        let created = {
            let store = self.store.lock().unwrap();
            match store.lookup_child(&p.id, name) {
                Ok(Some(_)) => return reply.error(Errno::EEXIST),
                Ok(None) => store.create_local_file(&p.id, name),
                Err(e) => Err(e),
            }
        };
        let node = match created {
            Ok(n) => n,
            Err(e) => {
                tracing::error!("create {name}: {e}");
                return reply.error(Errno::EIO);
            }
        };
        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        match self.prepare_write(&node, fh, true) {
            Ok((f, path)) => {
                let w = WriteState {
                    path,
                    dirty: true.into(),
                    committed: false.into(),
                    base_rev: None,
                };
                let h = Handle {
                    ino: node.ino,
                    file: Mutex::new(Some(Arc::new(f))),
                    write: Some(w),
                };
                self.handles.lock().unwrap().insert(fh, Arc::new(h));
                tracing::info!(name, parent = %p.name, "created locally");
                self.shared.kernel.remember(node.ino, p.ino, kname);
                self.name_warnings(&node);
                reply.created(
                    &self.ttl,
                    &self.attr(&node),
                    Generation(0),
                    FileHandle(fh),
                    FopenFlags::empty(),
                );
            }
            Err(e) => {
                tracing::error!("create {name}: {e}");
                reply.error(errno_of(&e));
            }
        }
    }

    fn write(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        data: &[u8],
        _write_flags: fuser::WriteFlags,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: fuser::ReplyWrite,
    ) {
        let Some(h) = self.handles.lock().unwrap().get(&fh.0).cloned() else {
            return reply.error(Errno::EBADF);
        };
        let Some(w) = h.write.as_ref() else {
            return reply.error(Errno::EBADF);
        };
        let Some(f) = h.file.lock().unwrap().clone() else {
            return reply.error(Errno::EBADF);
        };
        match f.write_all_at(data, offset) {
            Ok(()) => {
                w.dirty.store(true, Ordering::Relaxed);
                reply.written(data.len() as u32);
            }
            Err(e) => reply.error(Errno::from(e)),
        }
    }

    fn mkdir(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        _mode: u32,
        _umask: u32,
        _owner: fuser::Owner,
        reply: ReplyEntry,
    ) {
        let Some(name) = valid_name(name) else {
            return reply.error(Errno::EINVAL);
        };
        let p = match self.node(parent) {
            Ok(p) if p.is_dir() => p,
            Ok(_) => return reply.error(Errno::ENOTDIR),
            Err(e) => return reply.error(e),
        };
        if let Err(e) = self.check_writable(&p) {
            return reply.error(e);
        }
        let kname = name;
        let name = &*twake_core::names::nfc(name);
        let created = {
            let mut store = self.store.lock().unwrap();
            match store.lookup_child(&p.id, name) {
                Ok(Some(_)) => return reply.error(Errno::EEXIST),
                Ok(None) => store.create_local_dir(&p.id, name),
                Err(e) => Err(e),
            }
        };
        match created {
            Ok(n) => {
                tracing::info!(name, parent = %p.name, "directory created locally");
                self.shared.kernel.remember(n.ino, p.ino, kname);
                self.name_warnings(&n);
                self.shared.wake_local();
                reply.entry(&self.ttl, &self.attr(&n), Generation(0))
            }
            Err(e) => {
                tracing::error!("mkdir {name}: {e}");
                reply.error(Errno::EIO)
            }
        }
    }

    fn unlink(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        match self.remove(parent, name, false) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn rmdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        match self.remove(parent, name, true) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn rename(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        newparent: INodeNo,
        newname: &OsStr,
        flags: fuser::RenameFlags,
        _owner: Option<fuser::Owner>,
        reply: ReplyEmpty,
    ) {
        match self.do_rename(parent, name, newparent, newname, flags.bits()) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn opendir(&self, _req: &Request, ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        match self.node(ino) {
            Ok(n) if n.is_dir() => {
                let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
                reply.opened(FileHandle(fh), FopenFlags::empty())
            }
            Ok(_) => reply.error(Errno::ENOTDIR),
            Err(e) => reply.error(e),
        }
    }

    fn releasedir(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _flags: OpenFlags,
        reply: ReplyEmpty,
    ) {
        self.dir_listings.lock().unwrap().remove(&fh.0);
        reply.ok();
    }

    fn readdir(
        &self,
        _req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        mut reply: ReplyDirectory,
    ) {
        let kept = if offset > 0 {
            self.dir_listings.lock().unwrap().get(&fh.0).cloned()
        } else {
            None
        };
        let entries = match kept {
            Some(e) => e,
            None => match self.list_dir(ino) {
                Ok(e) => {
                    let e = Arc::new(e);
                    if fh.0 != 0 {
                        self.dir_listings.lock().unwrap().insert(fh.0, e.clone());
                    }
                    e
                }
                Err(e) => return reply.error(e),
            },
        };
        for (i, (ino, kind, name)) in entries.iter().enumerate().skip(offset as usize) {
            if reply.add(INodeNo(*ino), (i + 1) as u64, *kind, name) {
                break;
            }
        }
        reply.ok();
    }

    fn open(&self, _req: &Request, ino: INodeNo, flags: OpenFlags, _kill: bool, reply: ReplyOpen) {
        let n = match self.node(ino) {
            Ok(n) => n,
            Err(e) => return reply.error(e),
        };
        if n.is_dir() {
            return reply.error(Errno::EISDIR);
        }
        if flags.0 & libc::O_ACCMODE == libc::O_RDONLY {
            let fh = self.new_handle(n.ino, None, None);
            return reply.opened(FileHandle(fh), FopenFlags::empty());
        }
        if let Err(e) = self.check_writable(&n) {
            return reply.error(e);
        }
        // Writing: work on a copy (downloaded first unless truncated).
        let truncate = flags.0 & libc::O_TRUNC != 0;
        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        match self.prepare_write(&n, fh, truncate) {
            Ok((f, path)) => {
                let w = WriteState {
                    path,
                    dirty: truncate.into(),
                    committed: false.into(),
                    base_rev: base_rev_of(&n),
                };
                let h = Handle {
                    ino: n.ino,
                    file: Mutex::new(Some(Arc::new(f))),
                    write: Some(w),
                };
                self.handles.lock().unwrap().insert(fh, Arc::new(h));
                reply.opened(FileHandle(fh), FopenFlags::empty());
            }
            Err(e) => {
                if e.is_network() {
                    self.shared.net.set_offline();
                    self.offline_read(&n, &e);
                } else {
                    tracing::error!(name = %n.name, "open for writing failed: {e}");
                }
                reply.error(errno_of(&e));
            }
        }
    }

    fn read(
        &self,
        _req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        size: u32,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyData,
    ) {
        let Some(handle) = self.handles.lock().unwrap().get(&fh.0).cloned() else {
            return reply.error(Errno::EBADF);
        };
        let file = {
            let mut slot = handle.file.lock().unwrap();
            match slot.as_ref() {
                Some(f) => f.clone(),
                None => {
                    let node = match self.node(ino) {
                        Ok(n) => n,
                        Err(e) => return reply.error(e),
                    };
                    match self.open_content(&node) {
                        Ok(f) => {
                            let f = Arc::new(f);
                            *slot = Some(f.clone());
                            f
                        }
                        Err(e) => {
                            if e.is_network() {
                                self.offline_read(&node, &e);
                            } else {
                                tracing::error!(name = %node.name, "download failed: {e}");
                            }
                            return reply.error(errno_of(&e));
                        }
                    }
                }
            }
        };
        let mut buf = vec![0u8; size as usize];
        let mut done = 0;
        while done < buf.len() {
            match file.read_at(&mut buf[done..], offset + done as u64) {
                Ok(0) => break,
                Ok(n) => done += n,
                Err(e) => return reply.error(Errno::from(e)),
            }
        }
        reply.data(&buf[..done]);
    }

    fn flush(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _lock_owner: LockOwner,
        reply: ReplyEmpty,
    ) {
        // Close-to-open consistency: the kernel sends FLUSH synchronously from close(2), but RELEASE only afterwards,
        // in the background. Committing on release let a reader that opens the file right after the writer's close
        // see the previous content (an empty new file: flaky e2e `apps [views]`, 200 MB written then read back).
        let Some(h) = self.handles.lock().unwrap().get(&fh.0).cloned() else {
            return reply.ok();
        };
        if let Some(w) = h.write.as_ref()
            && w.dirty.swap(false, Ordering::AcqRel)
        {
            if let Err(e) = self.commit(h.ino, w) {
                w.dirty.store(true, Ordering::Relaxed); // retried on release
                tracing::error!(ino = h.ino, "commit of local change on close failed: {e}");
                return reply.error(errno_of(&e));
            }
            w.committed.store(true, Ordering::Relaxed);
        }
        reply.ok();
    }

    fn fsync(
        &self,
        _req: &Request,
        _ino: INodeNo,
        _fh: FileHandle,
        _datasync: bool,
        reply: ReplyEmpty,
    ) {
        reply.ok(); // the work file is a local file; the content is committed on release
    }

    fn release(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        _flush: bool,
        reply: ReplyEmpty,
    ) {
        let Some(h) = self.handles.lock().unwrap().remove(&fh.0) else {
            return reply.ok();
        };
        if let Some(w) = h.write.as_ref() {
            *h.file.lock().unwrap() = None; // close the work file
            // Normally committed by flush (close); here only what was written after the last flush.
            if w.dirty.load(Ordering::Relaxed) {
                if let Err(e) = self.commit(h.ino, w) {
                    tracing::error!(ino = h.ino, "commit of local change failed: {e}");
                    return reply.error(errno_of(&e));
                }
            } else if !w.committed.load(Ordering::Relaxed) {
                let _ = std::fs::remove_file(&w.path);
            }
        }
        reply.ok();
    }

    fn ioctl(
        &self,
        _req: &Request,
        _ino: INodeNo,
        _fh: FileHandle,
        _flags: fuser::IoctlFlags,
        _cmd: u32,
        _in_data: &[u8],
        _out_size: u32,
        reply: fuser::ReplyIoctl,
    ) {
        reply.error(Errno::from_i32(libc::ENOTTY)); // e.g. TCGETS from isatty(): not a tty
    }

    /// Target of a link of « Drives partagés » (P50), relative to that folder.
    fn readlink(&self, _req: &Request, ino: INodeNo, reply: fuser::ReplyData) {
        match self.link_by_ino(u64::from(ino)) {
            Some((_, _, target)) => reply.data(target.as_bytes()),
            None => reply.error(Errno::EINVAL),
        }
    }

    fn getxattr(&self, _req: &Request, ino: INodeNo, name: &OsStr, size: u32, reply: ReplyXattr) {
        if u64::from(ino) & LINK_INO_FLAG != 0 {
            return reply.error(Errno::from_i32(libc::ENODATA));
        }
        let n = match self.node(ino) {
            Ok(n) => n,
            Err(e) => return reply.error(e),
        };
        match self.xattr_value(&n, &name.to_string_lossy()) {
            Ok(Some(v)) => reply_xattr(reply, size, &v),
            Ok(None) => reply.error(Errno::from_i32(libc::ENODATA)),
            Err(e) => reply.error(e),
        }
    }

    fn listxattr(&self, _req: &Request, ino: INodeNo, size: u32, reply: ReplyXattr) {
        if u64::from(ino) & LINK_INO_FLAG != 0 {
            return reply_xattr(reply, size, &[]);
        }
        if let Err(e) = self.node(ino) {
            return reply.error(e);
        }
        let mut names = Vec::new();
        for name in [XATTR_STATE, XATTR_ID, XATTR_REV] {
            names.extend_from_slice(name.as_bytes());
            names.push(0);
        }
        reply_xattr(reply, size, &names);
    }
}
