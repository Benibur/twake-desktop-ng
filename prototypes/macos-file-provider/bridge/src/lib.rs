//! Throwaway feasibility probe: `twake-core` behind UniFFI for a File Provider extension.
//! Item identifier = SQLite inode (stable when a local item takes its server id).
use std::path::Path;
use std::sync::{Arc, Mutex};
use twake_core::api::{Client, Credentials};
use twake_core::store::{Node, Store};

uniffi::setup_scaffolding!();

const ROOT_INO: u64 = 1;

#[derive(Debug, thiserror::Error, uniffi::Error)]
#[uniffi(flat_error)]
pub enum FpError {
    #[error("not found: {0}")]
    NotFound(String),
    #[error("offline: {0}")]
    Offline(String),
    #[error("auth: {0}")]
    Auth(String),
    #[error("{0}")]
    Other(String),
}

impl From<twake_core::Error> for FpError {
    fn from(e: twake_core::Error) -> Self {
        if e.is_network() {
            Self::Offline(e.to_string())
        } else if e.is_auth() {
            Self::Auth(e.to_string())
        } else {
            Self::Other(e.to_string())
        }
    }
}

#[derive(uniffi::Record)]
pub struct FpItem {
    pub ino: u64,
    pub parent_ino: u64,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub rev: String,
    pub md5: Option<String>,
    pub mtime: i64,
    pub pinned: bool,
    /// Local change not on the server yet.
    pub pending: bool,
}

#[derive(uniffi::Record)]
pub struct FpPage {
    pub updated: Vec<FpItem>,
    pub deleted: Vec<u64>,
    pub anchor: i64,
    pub more: bool,
}

#[derive(uniffi::Record)]
pub struct FpPull {
    pub changes: u64,
    pub pages: u64,
    pub seconds: f64,
    pub db_seconds: f64,
}

#[derive(uniffi::Record)]
pub struct FpChanges {
    pub updated: Vec<FpItem>,
    pub deleted: Vec<u64>,
    pub anchor: i64,
}

#[derive(uniffi::Object)]
pub struct FpCore {
    client: Client,
    store: Mutex<Store>,
}

fn item(store: &Store, n: Node, parent: Option<u64>) -> Result<FpItem, FpError> {
    let parent_ino = match (parent, n.parent_id.as_deref()) {
        (Some(p), _) => p,
        (None, Some(id)) => store.node_by_id(id)?.map_or(ROOT_INO, |p| p.ino),
        (None, None) => ROOT_INO,
    };
    Ok(FpItem {
        ino: n.ino,
        parent_ino,
        is_dir: n.is_dir(),
        name: n.name,
        size: n.size,
        rev: n.rev,
        md5: n.md5,
        mtime: n.mtime,
        pinned: n.pinned,
        pending: store.has_pending_ops(n.ino)?,
    })
}

fn node(s: &Store, ino: u64) -> Result<Node, FpError> {
    s.node_by_ino(ino)?.ok_or_else(|| FpError::NotFound(ino.to_string()))
}

fn digest(path: &str) -> Result<(u64, String), FpError> {
    let io = |e: std::io::Error| FpError::Other(e.to_string());
    let mut w = twake_core::util::Md5Writer::new(std::io::sink());
    std::io::copy(&mut std::fs::File::open(path).map_err(io)?, &mut w).map_err(io)?;
    let size = w.written;
    Ok((size, w.finish().1))
}

impl FpCore {
    /// Sends the queued local changes; offline, they stay queued.
    fn send(&self, s: &mut Store) -> Result<(), FpError> {
        match twake_core::ops::run_pending(&self.client, s, &twake_core::ops::Ctx::default()) {
            Err(e) if !e.is_network() => Err(e.into()),
            _ => Ok(()),
        }
    }
}

#[uniffi::export]
impl FpCore {
    /// Changes after `anchor`, at most about `limit` updates (items sharing a number stay together).
    pub fn changes_page(&self, anchor: i64, limit: u32) -> Result<FpPage, FpError> {
        let s = self.store.lock().unwrap();
        let mut deleted = s.take_gone();
        let nodes = s.changed_since(anchor)?;
        let mut end = nodes.len().min(limit.max(1) as usize);
        while end > 0 && end < nodes.len() && nodes[end].local_seq == nodes[end - 1].local_seq {
            end += 1;
        }
        let more = end < nodes.len();
        let last = if more { nodes[end - 1].local_seq } else { s.local_seq()? };
        let mut updated = Vec::new();
        for n in nodes.into_iter().take(end) {
            if n.trashed {
                deleted.push(n.ino);
            } else {
                updated.push(item(&s, n, None)?);
            }
        }
        Ok(FpPage { updated, deleted, anchor: last, more })
    }

    /// New folder (`content` absent) or new file, whose content is at path `content` (ours to keep).
    pub fn create(&self, parent_ino: u64, name: String, content: Option<String>) -> Result<FpItem, FpError> {
        let name = twake_core::names::nfc(&name).into_owned();
        let mut s = self.store.lock().unwrap();
        let parent = node(&s, parent_ino)?.id;
        let ino = match &content {
            None => s.create_local_dir(&parent, &name)?.ino,
            Some(path) => {
                let ino = s.create_local_file(&parent, &name)?.ino;
                let (size, md5) = digest(path)?;
                s.set_local_content(ino, size, &md5)?;
                s.enqueue_upload(ino, None, path, &md5, size)?;
                ino
            }
        };
        self.send(&mut s)?;
        let n = node(&s, ino)?;
        item(&s, n, None)
    }

    pub fn write(&self, ino: u64, content: String) -> Result<FpItem, FpError> {
        let mut s = self.store.lock().unwrap();
        let rev = node(&s, ino)?.rev;
        let (size, md5) = digest(&content)?;
        s.set_local_content(ino, size, &md5)?;
        s.enqueue_upload(ino, Some(rev.as_str()).filter(|r| !r.is_empty()), &content, &md5, size)?;
        self.send(&mut s)?;
        let n = node(&s, ino)?;
        item(&s, n, None)
    }

    pub fn rename(&self, ino: u64, parent_ino: u64, name: String) -> Result<FpItem, FpError> {
        let mut s = self.store.lock().unwrap();
        let parent = node(&s, parent_ino)?.id;
        s.local_move(ino, &parent, &twake_core::names::nfc(&name))?;
        self.send(&mut s)?;
        let n = node(&s, ino)?;
        item(&s, n, None)
    }

    pub fn trash(&self, ino: u64) -> Result<(), FpError> {
        let mut s = self.store.lock().unwrap();
        s.local_trash(ino, 0.0, false)?;
        self.send(&mut s)
    }

    /// Retries what waited while offline; returns how many changes still wait.
    pub fn flush(&self) -> Result<u64, FpError> {
        let mut s = self.store.lock().unwrap();
        self.send(&mut s)?;
        Ok(s.pending_ops()?)
    }

    #[uniffi::constructor]
    pub fn open(db: String, instance: String, token: String) -> Result<Arc<Self>, FpError> {
        let client = Client::new(&Credentials {
            instance,
            access_token: token,
        })?;
        Ok(Arc::new(Self {
            client,
            store: Mutex::new(Store::open(Path::new(&db))?),
        }))
    }

    pub fn pull(&self) -> Result<FpPull, FpError> {
        let mut s = self.store.lock().unwrap();
        let p = twake_core::sync::pull(&self.client, &mut s, twake_core::sync::PAGE_SIZE)?;
        Ok(FpPull {
            changes: p.changes,
            pages: p.pages,
            seconds: p.seconds,
            db_seconds: p.db_seconds,
        })
    }

    pub fn item(&self, ino: u64) -> Result<FpItem, FpError> {
        let s = self.store.lock().unwrap();
        let n = s
            .node_by_ino(ino)?
            .filter(|n| !n.trashed)
            .ok_or_else(|| FpError::NotFound(ino.to_string()))?;
        item(&s, n, None)
    }

    pub fn children(&self, parent_ino: u64) -> Result<Vec<FpItem>, FpError> {
        let s = self.store.lock().unwrap();
        let p = s
            .node_by_ino(parent_ino)?
            .ok_or_else(|| FpError::NotFound(parent_ino.to_string()))?;
        s.children(&p.id)?
            .into_iter()
            .map(|n| item(&s, n, Some(parent_ino)))
            .collect()
    }

    pub fn anchor(&self) -> Result<i64, FpError> {
        Ok(self.store.lock().unwrap().local_seq()?)
    }

    pub fn changes_since(&self, anchor: i64) -> Result<FpChanges, FpError> {
        let s = self.store.lock().unwrap();
        let mut deleted = s.take_gone();
        let mut updated = Vec::new();
        for n in s.changed_since(anchor)? {
            if n.trashed {
                deleted.push(n.ino);
            } else {
                updated.push(item(&s, n, None)?);
            }
        }
        Ok(FpChanges {
            updated,
            deleted,
            anchor: s.local_seq()?,
        })
    }

    /// Streams the content to `dest`; returns its md5 (the store lock is not held meanwhile).
    pub fn download(&self, ino: u64, dest: String) -> Result<String, FpError> {
        let id = {
            let s = self.store.lock().unwrap();
            s.node_by_ino(ino)?
                .ok_or_else(|| FpError::NotFound(ino.to_string()))?
                .id
        };
        let f = std::fs::File::create(&dest).map_err(|e| FpError::Other(e.to_string()))?;
        let d = self
            .client
            .download(None, &id, std::io::BufWriter::new(f))?;
        Ok(d.md5)
    }
}
