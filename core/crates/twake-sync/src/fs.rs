//! FUSE 3 filesystem over the SQLite store.
//!
//! - lookup / getattr / readdir are answered from SQLite only: the tree stays browsable offline.
//! - read downloads the file on first use into the content cache (md5 checked), then serves
//!   it from there. Offline and not cached → EIO (logged), as in the architecture (§ 3.4).
//! - extended attributes: `user.twake.state` = online | cached, plus `user.twake.id` and
//!   `user.twake.rev` for debugging.
//! - write path (simple cases): create / open for writing / write / truncate go to a work
//!   file in the cache; on `release` the new content is recorded (local_seq bumped) and an
//!   upload is queued in `ops` (offline queue), executed by the sync engine thread.
//! - tree operations: mkdir, rename/move, unlink/rmdir (to the Twake trash) are applied to
//!   SQLite at once (visible immediately, offline included) and queued as ops.
//!   A rename onto an existing file ("atomic save" of editors: write a temp file, rename
//!   it over the original) uploads the content as a **new version of the target** (same
//!   server id, `If-Match`), not as a new file.

use fuser::{
    Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, LockOwner,
    OpenFlags, ReplyAttr, ReplyData, ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyXattr,
    Request,
};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};
use twake_core::api::Client;
use twake_core::cache::ContentCache;
use twake_core::store::{Node, Store};
use twake_core::util::Md5Writer;
use twake_core::{Error, ROOT_DIR_ID};

const TTL: Duration = Duration::from_secs(1);
pub const XATTR_STATE: &str = "user.twake.state";
const XATTR_ID: &str = "user.twake.id";
const XATTR_REV: &str = "user.twake.rev";

struct Handle {
    ino: u64,
    file: Mutex<Option<Arc<File>>>,
    write: Option<WriteState>,
}

/// State of a handle opened for writing.
struct WriteState {
    path: std::path::PathBuf,
    dirty: std::sync::atomic::AtomicBool,
    /// Server revision the edit is based on (If-Match); None for a new file.
    base_rev: Option<String>,
}

/// Shared "offline hint": Unix time of the last network failure (0 = online).
/// Set by failed downloads and by the poll thread, cleared by a successful pull.
/// While it is recent, reads of non-cached files fail at once instead of waiting
/// for DNS/connect timeouts again (the kernel may retry a failed read several times).
#[derive(Clone, Default)]
pub struct NetState(Arc<AtomicU64>);

impl NetState {
    const HOLD_SECS: u64 = 10;
    fn now() -> u64 {
        std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    }
    pub fn set_offline(&self) {
        self.0.store(Self::now(), Ordering::Relaxed);
    }
    pub fn set_online(&self) {
        self.0.store(0, Ordering::Relaxed);
    }
    pub fn recently_offline(&self) -> bool {
        let t = self.0.load(Ordering::Relaxed);
        t != 0 && Self::now().saturating_sub(t) < Self::HOLD_SECS
    }
}

pub struct TwakeFs {
    store: Mutex<Store>,
    client: Option<Arc<Client>>,
    cache: ContentCache,
    uid: u32,
    gid: u32,
    handles: Mutex<HashMap<u64, Arc<Handle>>>,
    next_fh: AtomicU64,
    net: NetState,
    /// Wakes the ops thread when an upload is queued.
    ops_signal: Mutex<Option<std::sync::mpsc::Sender<()>>>,
}

fn errno_of(e: &Error) -> Errno {
    match e {
        Error::NotFound(_) => Errno::ENOENT,
        _ => Errno::EIO,
    }
}

impl TwakeFs {
    pub fn new(
        store: Store,
        client: Option<Arc<Client>>,
        cache: ContentCache,
        net: NetState,
    ) -> Self {
        // SAFETY: getuid/getgid cannot fail.
        let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
        Self {
            store: Mutex::new(store),
            client,
            cache,
            uid,
            gid,
            handles: Mutex::new(HashMap::new()),
            next_fh: AtomicU64::new(1),
            net,
            ops_signal: Mutex::new(None),
        }
    }

    pub fn set_ops_signal(&self, tx: std::sync::mpsc::Sender<()>) {
        *self.ops_signal.lock().unwrap() = Some(tx);
    }

    fn work_path(&self, ino: u64, fh: u64) -> std::path::PathBuf {
        self.cache
            .dir()
            .join("work")
            .join(format!("{ino}-{fh}-{}", std::process::id()))
    }

    /// Creates the work file of a write handle: a copy of the current content, or empty.
    fn prepare_write(
        &self,
        node: &Node,
        fh: u64,
        truncate: bool,
    ) -> Result<(File, std::path::PathBuf), Error> {
        let path = self.work_path(node.ino, fh);
        std::fs::create_dir_all(path.parent().unwrap())?;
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
        let mut hw = twake_core::util::Md5Writer::new(std::io::sink());
        std::io::copy(&mut f, &mut hw)?;
        let size = hw.written;
        let (_, md5) = hw.finish();
        let path = w.path.to_string_lossy().into_owned();
        let obsolete = {
            let store = self.store.lock().unwrap();
            store.set_local_content(ino, size, &md5)?;
            let node = store
                .node_by_ino(ino)?
                .ok_or_else(|| Error::NotFound(format!("ino {ino}")))?;
            let old_cache = store.cache_put(&twake_core::store::CacheEntry {
                id: node.id.clone(),
                rev: node.rev.clone(),
                md5: md5.clone(),
                size,
                path: path.clone(),
            })?;
            let old_op = store.enqueue_upload(ino, w.base_rev.as_deref(), &path, &md5, size)?;
            tracing::info!(ino, id = %node.id, name = %node.name, bytes = size, "local change queued for upload");
            [old_cache, old_op]
        };
        for old in obsolete.into_iter().flatten().filter(|p| p != &path) {
            let _ = std::fs::remove_file(old);
        }
        self.signal_ops();
        Ok(())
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

    /// Opens the cached content of `node`, downloading it first if needed.
    fn open_content(&self, node: &Node) -> Result<File, Error> {
        if node.size == 0 {
            return Ok(File::open("/dev/null")?); // nothing to download
        }
        if let Some(f) = self.cached_file(node)? {
            return Ok(f);
        }
        let lock = self.cache.lock_for(&node.id);
        let _guard = lock.lock().unwrap();
        // Another reader may have downloaded it while we waited.
        if let Some(f) = self.cached_file(node)? {
            return Ok(f);
        }
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| Error::Network("no credentials: offline-only mount".into()))?;
        if self.net.recently_offline() {
            return Err(Error::Network("offline (recent network failure)".into()));
        }
        let t0 = std::time::Instant::now();
        let entry = match self.cache.download(client, node) {
            Ok(e) => e,
            Err(e) => {
                if e.is_network() {
                    self.net.set_offline();
                }
                return Err(e);
            }
        };
        tracing::info!(
            id = %node.id, name = %node.name, bytes = entry.size,
            ms = t0.elapsed().as_millis() as u64, "downloaded on demand"
        );
        let old = self.store.lock().unwrap().cache_put(&entry)?;
        if let Some(old) = old {
            let _ = std::fs::remove_file(old);
        }
        Ok(File::open(&entry.path)?)
    }

    fn cached_file(&self, node: &Node) -> Result<Option<File>, Error> {
        let entry = self.store.lock().unwrap().cache_valid_for(node)?;
        match entry {
            Some(e) => match File::open(&e.path) {
                Ok(f) => {
                    let _ = self.store.lock().unwrap().cache_touch(&node.id);
                    Ok(Some(f))
                }
                Err(_) => Ok(None), // cache file removed behind our back: re-download
            },
            None => Ok(None),
        }
    }

    fn signal_ops(&self) {
        if let Some(tx) = self.ops_signal.lock().unwrap().as_ref() {
            let _ = tx.send(());
        }
    }

    fn store_err(what: &str, e: Error) -> Errno {
        tracing::error!("{what}: {e}");
        errno_of(&e)
    }

    /// unlink (`dir == false`) or rmdir (`dir == true`) of `name` in `parent`.
    fn remove(&self, parent: INodeNo, name: &OsStr, dir: bool) -> Result<(), Errno> {
        let name = name.to_str().ok_or(Errno::ENOENT)?;
        let p = self.node(parent)?;
        let obsolete = {
            let mut store = self.store.lock().unwrap();
            let n = store
                .child(&p.id, name)
                .map_err(|e| Self::store_err("remove", e))?
                .ok_or(Errno::ENOENT)?;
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
                .local_trash(n.ino)
                .map_err(|e| Self::store_err("trash", e))?;
            tracing::info!(name, id = %n.id, "deleted locally (to the Twake trash)");
            obsolete
        };
        for path in obsolete {
            if !self.path_in_use(&path) {
                let _ = std::fs::remove_file(path);
            }
        }
        self.signal_ops();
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
        let newname = valid_name(newname).ok_or(Errno::EINVAL)?;
        let p = self.node(parent)?;
        let np = self.node(newparent)?;
        if !np.is_dir() {
            return Err(Errno::ENOTDIR);
        }
        let (src, dst) = {
            let store = self.store.lock().unwrap();
            let src = store
                .child(&p.id, name)
                .map_err(|e| Self::store_err("rename", e))?
                .ok_or(Errno::ENOENT)?;
            let dst = store
                .child(&np.id, newname)
                .map_err(|e| Self::store_err("rename", e))?;
            (src, dst)
        };
        let Some(dst) = dst else {
            // Plain rename and/or move.
            self.store
                .lock()
                .unwrap()
                .local_move(src.ino, &np.id, newname)
                .map_err(|e| Self::store_err("rename", e))?;
            tracing::info!(from = name, to = newname, id = %src.id, "renamed/moved locally");
            self.signal_ops();
            return Ok(());
        };
        if dst.ino == src.ino {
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
                    .local_trash(dst.ino)
                    .map_err(|e| Self::store_err("rename", e))?;
                store
                    .local_move(src.ino, &np.id, newname)
                    .map_err(|e| Self::store_err("rename", e))?;
                drop(store);
                self.signal_ops();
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
                std::fs::create_dir_all(path.parent().unwrap())?;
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
            if !self.path_in_use(&path) {
                let _ = std::fs::remove_file(path);
            }
        }
        tracing::info!(from = name, to = newname, target = %dst.id, "rename-over: new version of the target queued");
        self.signal_ops();
        Ok(())
    }

    fn xattr_value(&self, node: &Node, name: &str) -> Result<Option<Vec<u8>>, Errno> {
        Ok(match name {
            XATTR_STATE if !node.is_dir() => {
                // An empty file has no content to download: always available.
                let cached = node.size == 0
                    || self
                        .store
                        .lock()
                        .unwrap()
                        .cache_valid_for(node)
                        .map_err(|_| Errno::EIO)?
                        .is_some_and(|e| std::path::Path::new(&e.path).exists());
                Some(if cached {
                    b"cached".to_vec()
                } else {
                    b"online".to_vec()
                })
            }
            XATTR_ID => Some(node.id.as_bytes().to_vec()),
            XATTR_REV => Some(node.rev.as_bytes().to_vec()),
            _ => None,
        })
    }
}

/// Name accepted by the server (no '/', NUL, CR, LF; not "." or "..").
fn valid_name(name: &OsStr) -> Option<&str> {
    let s = name.to_str()?;
    (!s.is_empty() && s != "." && s != ".." && !s.contains(['/', '\0', '\n', '\r'])).then_some(s)
}

fn base_rev_of(n: &Node) -> Option<String> {
    (!n.id.starts_with(twake_core::store::TMP_ID_PREFIX)).then(|| n.rev.clone())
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
        match self.store.lock().unwrap().child(&p.id, name) {
            Ok(Some(n)) => reply.entry(&TTL, &self.attr(&n), Generation(0)),
            Ok(None) => reply.error(Errno::ENOENT),
            Err(e) => {
                tracing::error!("lookup: {e}");
                reply.error(Errno::EIO)
            }
        }
    }

    fn getattr(&self, _req: &Request, ino: INodeNo, _fh: Option<FileHandle>, reply: ReplyAttr) {
        match self.node(ino) {
            Ok(n) => {
                let mut a = self.attr(&n);
                if let Some(size) = self.open_write_size(n.ino) {
                    a.size = size;
                    a.blocks = size.div_ceil(512);
                }
                reply.attr(&TTL, &a)
            }
            Err(e) => reply.error(e),
        }
    }

    fn setattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        _mode: Option<u32>,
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
        // Modes, owners and times are not synchronized: accepted and ignored.
        let node = match self.node(ino) {
            Ok(n) => n,
            Err(e) => return reply.error(e),
        };
        if let Some(size) = size {
            if node.is_dir() {
                return reply.error(Errno::EISDIR);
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
        reply.attr(&TTL, &a);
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
        let created = {
            let store = self.store.lock().unwrap();
            match store.child(&p.id, name) {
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
                    base_rev: None,
                };
                let h = Handle {
                    ino: node.ino,
                    file: Mutex::new(Some(Arc::new(f))),
                    write: Some(w),
                };
                self.handles.lock().unwrap().insert(fh, Arc::new(h));
                tracing::info!(name, parent = %p.name, "created locally");
                reply.created(
                    &TTL,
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
        let created = {
            let mut store = self.store.lock().unwrap();
            match store.child(&p.id, name) {
                Ok(Some(_)) => return reply.error(Errno::EEXIST),
                Ok(None) => store.create_local_dir(&p.id, name),
                Err(e) => Err(e),
            }
        };
        match created {
            Ok(n) => {
                tracing::info!(name, parent = %p.name, "directory created locally");
                self.signal_ops();
                reply.entry(&TTL, &self.attr(&n), Generation(0))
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

    fn readdir(
        &self,
        _req: &Request,
        ino: INodeNo,
        _fh: FileHandle,
        offset: u64,
        mut reply: ReplyDirectory,
    ) {
        let dir = match self.node(ino) {
            Ok(n) if n.is_dir() => n,
            Ok(_) => return reply.error(Errno::ENOTDIR),
            Err(e) => return reply.error(e),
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
        let children = match store.children(&dir.id) {
            Ok(c) => c,
            Err(e) => {
                tracing::error!("readdir: {e}");
                return reply.error(Errno::EIO);
            }
        };
        drop(store);
        let mut entries: Vec<(u64, FileType, String)> = vec![
            (dir.ino, FileType::Directory, ".".into()),
            (parent_ino, FileType::Directory, "..".into()),
        ];
        entries.extend(children.into_iter().map(|c| {
            let t = if c.is_dir() {
                FileType::Directory
            } else {
                FileType::RegularFile
            };
            (c.ino, t, c.name)
        }));
        for (i, (ino, kind, name)) in entries.into_iter().enumerate().skip(offset as usize) {
            if reply.add(INodeNo(ino), (i + 1) as u64, kind, name) {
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
        // Writing: work on a copy (downloaded first unless truncated).
        let truncate = flags.0 & libc::O_TRUNC != 0;
        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        match self.prepare_write(&n, fh, truncate) {
            Ok((f, path)) => {
                let w = WriteState {
                    path,
                    dirty: truncate.into(),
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
                    self.net.set_offline();
                    tracing::warn!(name = %n.name, "offline: cannot open for writing, not downloaded ({e})");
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
                                tracing::warn!(name = %node.name, "offline: \"{}\" is not downloaded ({e})", node.name);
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
        _fh: FileHandle,
        _lock_owner: LockOwner,
        reply: ReplyEmpty,
    ) {
        reply.ok(); // the content is committed on release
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
            if w.dirty.load(Ordering::Relaxed) {
                if let Err(e) = self.commit(h.ino, w) {
                    tracing::error!(ino = h.ino, "commit of local change failed: {e}");
                    return reply.error(errno_of(&e));
                }
            } else {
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

    fn getxattr(&self, _req: &Request, ino: INodeNo, name: &OsStr, size: u32, reply: ReplyXattr) {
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
        let n = match self.node(ino) {
            Ok(n) => n,
            Err(e) => return reply.error(e),
        };
        let mut names = Vec::new();
        let list: &[&str] = if n.is_dir() {
            &[XATTR_ID, XATTR_REV]
        } else {
            &[XATTR_STATE, XATTR_ID, XATTR_REV]
        };
        for name in list {
            names.extend_from_slice(name.as_bytes());
            names.push(0);
        }
        reply_xattr(reply, size, &names);
    }
}
