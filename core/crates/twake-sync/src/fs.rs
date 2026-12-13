//! FUSE 3 filesystem over the SQLite store (read path).
//!
//! - lookup / getattr / readdir are answered from SQLite only: the tree stays browsable offline.
//! - read downloads the file on first use into the content cache (md5 checked), then serves
//!   it from there. Offline and not cached → EIO (logged), as in the architecture (§ 3.4).
//! - extended attributes: `user.twake.state` = online | cached, plus `user.twake.id` and
//!   `user.twake.rev` for debugging.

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
use twake_core::{Error, ROOT_DIR_ID};

const TTL: Duration = Duration::from_secs(1);
pub const XATTR_STATE: &str = "user.twake.state";
const XATTR_ID: &str = "user.twake.id";
const XATTR_REV: &str = "user.twake.rev";

struct Handle {
    file: Mutex<Option<Arc<File>>>,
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
        std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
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
}

fn errno_of(e: &Error) -> Errno {
    match e {
        Error::NotFound(_) => Errno::ENOENT,
        _ => Errno::EIO,
    }
}

impl TwakeFs {
    pub fn new(store: Store, client: Option<Arc<Client>>, cache: ContentCache, net: NetState) -> Self {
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
            (FileType::RegularFile, if n.executable { 0o755 } else { 0o644 }, 1)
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
                Some(if cached { b"cached".to_vec() } else { b"online".to_vec() })
            }
            XATTR_ID => Some(node.id.as_bytes().to_vec()),
            XATTR_REV => Some(node.rev.as_bytes().to_vec()),
            _ => None,
        })
    }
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
    fn lookup(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        let Some(name) = name.to_str() else { return reply.error(Errno::ENOENT) };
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
            Ok(n) => reply.attr(&TTL, &self.attr(&n)),
            Err(e) => reply.error(e),
        }
    }

    fn readdir(&self, _req: &Request, ino: INodeNo, _fh: FileHandle, offset: u64, mut reply: ReplyDirectory) {
        let dir = match self.node(ino) {
            Ok(n) if n.is_dir() => n,
            Ok(_) => return reply.error(Errno::ENOTDIR),
            Err(e) => return reply.error(e),
        };
        let store = self.store.lock().unwrap();
        let parent_ino = match dir.parent_id.as_deref() {
            Some(pid) if dir.id != ROOT_DIR_ID => store.node_by_id(pid).ok().flatten().map(|p| p.ino).unwrap_or(1),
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
        let mut entries: Vec<(u64, FileType, String)> =
            vec![(dir.ino, FileType::Directory, ".".into()), (parent_ino, FileType::Directory, "..".into())];
        entries.extend(children.into_iter().map(|c| {
            let t = if c.is_dir() { FileType::Directory } else { FileType::RegularFile };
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
        if flags.0 & libc::O_ACCMODE != libc::O_RDONLY {
            return reply.error(Errno::EROFS);
        }
        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        self.handles.lock().unwrap().insert(fh, Arc::new(Handle { file: Mutex::new(None) }));
        reply.opened(FileHandle(fh), FopenFlags::empty());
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

    fn flush(&self, _req: &Request, _ino: INodeNo, _fh: FileHandle, _lock_owner: LockOwner, reply: ReplyEmpty) {
        reply.ok(); // read-only for now: nothing to flush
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
        self.handles.lock().unwrap().remove(&fh.0);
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
        let list: &[&str] = if n.is_dir() { &[XATTR_ID, XATTR_REV] } else { &[XATTR_STATE, XATTR_ID, XATTR_REV] };
        for name in list {
            names.extend_from_slice(name.as_bytes());
            names.push(0);
        }
        reply_xattr(reply, size, &names);
    }
}
