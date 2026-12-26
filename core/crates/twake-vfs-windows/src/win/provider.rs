//! Cloud Files callbacks: FETCH_DATA streams the download of a placeholder from Twake
//! (hydration on open), CANCEL_FETCH_DATA aborts it. NOTIFY_DELETE and NOTIFY_RENAME refuse
//! (asked by another process) what the account may not do: delete, rename or move the local
//! « Drives partagés » folder and the roots of the shared drives, change anything in a
//! read-only shared drive or folder, move something into one (Cloud Files can refuse deletes
//! and renames, not writes: those are handled by the engine, see `engine.rs`).
//!
//! Callbacks run on threads of the Cloud Files platform; they block while the content is
//! downloaded (each TRANSFER_DATA resets the platform's 60 s timeout). Data is sent in
//! 1 MiB chunks (multiples of 4 KiB, as required; only the last one may be shorter).

use super::cf;
use std::collections::HashSet;
use std::io::Write;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use twake_core::api::Client;
use twake_core::store::Store;
use windows::Win32::Foundation::{
    NTSTATUS, STATUS_CLOUD_FILE_ACCESS_DENIED, STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE,
    STATUS_CLOUD_FILE_REQUEST_CANCELED, STATUS_CLOUD_FILE_UNSUCCESSFUL,
};
use windows::Win32::Storage::CloudFilters::*;
use windows::core::PCWSTR;

const CHUNK: usize = 1 << 20;
/// A network failure seen less than this long ago makes reads fail at once.
const OFFLINE_HINT_SECS: i64 = 10;

pub struct Provider {
    /// The sync root (absolute), to find the folder a rename targets.
    pub root: std::path::PathBuf,
    pub client: Option<Arc<Client>>,
    pub store: Mutex<Store>,
    /// Unix time of the last network failure (0: online).
    pub offline_since: Arc<AtomicI64>,
    /// Hydrated files and their last use (cache eviction, `cache.rs`).
    pub hydrated: Arc<super::cache::Hydrated>,
    cancelled: Mutex<HashSet<i64>>,
}

static PROVIDER: OnceLock<Provider> = OnceLock::new();
/// Called after each hydration done (the full-text indexer looks at the new content).
static ON_HYDRATED: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// Sets the callback run after each hydration done (once).
pub fn on_hydrated(f: impl Fn() + Send + Sync + 'static) {
    let _ = ON_HYDRATED.set(Box::new(f));
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

impl Provider {
    pub fn install(
        root: std::path::PathBuf,
        client: Option<Arc<Client>>,
        store: Store,
        offline_since: Arc<AtomicI64>,
        hydrated: Arc<super::cache::Hydrated>,
    ) {
        let _ = PROVIDER.set(Provider {
            root,
            client,
            store: Mutex::new(store),
            offline_since,
            hydrated,
            cancelled: Mutex::new(HashSet::new()),
        });
    }

    fn offline_hint(&self) -> bool {
        let t = self.offline_since.load(Ordering::Relaxed);
        t != 0 && now() - t < OFFLINE_HINT_SECS
    }
}

/// Connects the sync root: from now on, opening a placeholder calls us back.
pub fn connect(root: &std::path::Path) -> anyhow::Result<CF_CONNECTION_KEY> {
    let table: &'static [CF_CALLBACK_REGISTRATION] = Box::leak(Box::new([
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_FETCH_DATA,
            Callback: Some(on_fetch_data),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_CANCEL_FETCH_DATA,
            Callback: Some(on_cancel_fetch_data),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_DELETE,
            Callback: Some(on_notify_delete),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_RENAME,
            Callback: Some(on_notify_rename),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_FILE_CLOSE_COMPLETION,
            Callback: Some(on_close_completion),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NONE,
            Callback: None,
        },
    ]));
    let w = cf::wide(&root.to_string_lossy());
    // SAFETY: the table is 'static and NONE-terminated.
    let key = unsafe {
        CfConnectSyncRoot(
            PCWSTR(w.as_ptr()),
            table.as_ptr(),
            None,
            CF_CONNECT_FLAG_REQUIRE_PROCESS_INFO | CF_CONNECT_FLAG_REQUIRE_FULL_FILE_PATH,
        )
    }?;
    Ok(key)
}

pub fn disconnect(key: CF_CONNECTION_KEY) {
    // SAFETY: key from CfConnectSyncRoot.
    unsafe {
        let _ = CfDisconnectSyncRoot(key);
    }
}

struct Transfer {
    key: CF_CONNECTION_KEY,
    transfer_key: i64,
    request_key: i64,
}

impl Transfer {
    fn send(&self, offset: i64, data: &[u8], status: NTSTATUS) -> windows::core::Result<()> {
        let info = CF_OPERATION_INFO {
            StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
            Type: CF_OPERATION_TYPE_TRANSFER_DATA,
            ConnectionKey: self.key,
            TransferKey: self.transfer_key,
            CorrelationVector: std::ptr::null(),
            SyncStatus: std::ptr::null(),
            RequestKey: self.request_key,
        };
        let mut params = CF_OPERATION_PARAMETERS {
            ParamSize: (std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous)
                + std::mem::size_of::<CF_OPERATION_PARAMETERS_0_0>()) as u32,
            Anonymous: CF_OPERATION_PARAMETERS_0 {
                TransferData: CF_OPERATION_PARAMETERS_0_0 {
                    Flags: CF_OPERATION_TRANSFER_DATA_FLAG_NONE,
                    CompletionStatus: status,
                    Buffer: data.as_ptr() as *const _,
                    Offset: offset,
                    Length: data.len() as i64,
                },
            },
        };
        // SAFETY: structures fully initialized; buffer outlives the call.
        unsafe { CfExecute(&info, &mut params) }
    }

    fn fail(&self, offset: i64, length: i64, status: NTSTATUS) {
        let info = CF_OPERATION_INFO {
            StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
            Type: CF_OPERATION_TYPE_TRANSFER_DATA,
            ConnectionKey: self.key,
            TransferKey: self.transfer_key,
            CorrelationVector: std::ptr::null(),
            SyncStatus: std::ptr::null(),
            RequestKey: self.request_key,
        };
        let mut params = CF_OPERATION_PARAMETERS {
            ParamSize: (std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous)
                + std::mem::size_of::<CF_OPERATION_PARAMETERS_0_0>()) as u32,
            Anonymous: CF_OPERATION_PARAMETERS_0 {
                TransferData: CF_OPERATION_PARAMETERS_0_0 {
                    Flags: CF_OPERATION_TRANSFER_DATA_FLAG_NONE,
                    CompletionStatus: status,
                    Buffer: std::ptr::null(),
                    Offset: offset,
                    Length: length,
                },
            },
        };
        // SAFETY: as above.
        if let Err(e) = unsafe { CfExecute(&info, &mut params) } {
            tracing::warn!("reporting a failed transfer: {e}");
        }
    }

    /// The content changed on the server since the placeholder was made (other size): the
    /// hydration starts again with the new size, then the new content is transferred
    /// (EDGE-DL-06, BUG-FUZZ-2 on Linux).
    fn restart(&self, ident: &[u8], size: i64) -> windows::core::Result<()> {
        let info = CF_OPERATION_INFO {
            StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
            Type: CF_OPERATION_TYPE_RESTART_HYDRATION,
            ConnectionKey: self.key,
            TransferKey: self.transfer_key,
            CorrelationVector: std::ptr::null(),
            SyncStatus: std::ptr::null(),
            RequestKey: self.request_key,
        };
        // Basic information left to zero: dates and attributes unchanged.
        let meta = CF_FS_METADATA {
            FileSize: size,
            ..Default::default()
        };
        let mut params = CF_OPERATION_PARAMETERS {
            ParamSize: (std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous)
                + std::mem::size_of::<CF_OPERATION_PARAMETERS_0_3>()) as u32,
            Anonymous: CF_OPERATION_PARAMETERS_0 {
                RestartHydration: CF_OPERATION_PARAMETERS_0_3 {
                    Flags: CF_OPERATION_RESTART_HYDRATION_FLAG_NONE,
                    FsMetadata: &meta,
                    FileIdentity: ident.as_ptr() as *const _,
                    FileIdentityLength: ident.len() as u32,
                },
            },
        };
        // SAFETY: structures fully initialized; `meta` and `ident` outlive the call.
        unsafe { CfExecute(&info, &mut params) }
    }

    fn progress(&self, total: i64, done: i64) {
        // SAFETY: keys from the callback info.
        unsafe {
            let _ = CfReportProviderProgress(self.key, self.transfer_key, total, done);
        }
    }
}

/// Writer handed to `Client::download`: forwards the stream to the placeholder.
struct TransferWriter<'a> {
    t: &'a Transfer,
    p: &'a Provider,
    total: i64,
    offset: i64,
    buf: Vec<u8>,
    /// The stream went past `total` (content changed on the server).
    larger: bool,
}

impl Write for TransferWriter<'_> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self
            .p
            .cancelled
            .lock()
            .unwrap()
            .contains(&self.t.transfer_key)
        {
            return Err(std::io::Error::other("hydration cancelled"));
        }
        self.buf.extend_from_slice(data);
        // More than the placeholder holds: the content changed on the server since.
        if self.offset + self.buf.len() as i64 > self.total {
            self.larger = true;
            return Err(std::io::Error::other("content larger than the placeholder"));
        }
        while self.buf.len() >= CHUNK {
            self.t
                .send(self.offset, &self.buf[..CHUNK], NTSTATUS(0))
                .map_err(std::io::Error::other)?;
            self.offset += CHUNK as i64;
            self.buf.drain(..CHUNK);
            self.t.progress(self.total, self.offset);
        }
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

unsafe extern "system" fn on_fetch_data(
    info: *const CF_CALLBACK_INFO,
    params: *const CF_CALLBACK_PARAMETERS,
) {
    // SAFETY: the platform passes valid structures for the duration of the callback.
    let (info, fd) = unsafe { (&*info, (*params).Anonymous.FetchData) };
    let t = Transfer {
        key: info.ConnectionKey,
        transfer_key: info.TransferKey,
        request_key: info.RequestKey,
    };
    // SAFETY: identity buffer described by the callback info.
    let ident = unsafe {
        std::slice::from_raw_parts(
            info.FileIdentity as *const u8,
            info.FileIdentityLength as usize,
        )
    };
    // SAFETY: NormalizedPath is a valid NUL-terminated string (or null).
    let path = unsafe { info.NormalizedPath.to_string() }.unwrap_or_default();
    let (off, len) = (fd.RequiredFileOffset, fd.RequiredLength);
    let Some(p) = PROVIDER.get() else {
        return t.fail(off, len, STATUS_CLOUD_FILE_UNSUCCESSFUL);
    };
    let started = std::time::Instant::now();
    match fetch(p, &t, ident, info.FileSize) {
        Ok(bytes) => {
            if let Some(ino) = cf::parse_identity(ident) {
                p.hydrated.touch(ino, bytes, now());
            }
            tracing::info!(
                path,
                bytes,
                ms = started.elapsed().as_millis() as u64,
                "hydrated (FETCH_DATA)"
            );
            if let Some(f) = ON_HYDRATED.get() {
                f();
            }
        }
        Err((status, msg)) => {
            tracing::warn!(path, "hydration failed: {msg}");
            t.fail(off, len, status);
        }
    }
    p.cancelled.lock().unwrap().remove(&info.TransferKey);
}

/// Streams the whole file (full hydration policy) from offset 0.
fn fetch(p: &Provider, t: &Transfer, ident: &[u8], size: i64) -> Result<u64, (NTSTATUS, String)> {
    let unsuccessful = |m: String| (STATUS_CLOUD_FILE_UNSUCCESSFUL, m);
    let ino = cf::parse_identity(ident).ok_or_else(|| unsuccessful("bad identity".into()))?;
    let node = p
        .store
        .lock()
        .unwrap()
        .node_by_ino(ino)
        .map_err(|e| unsuccessful(e.to_string()))?
        .ok_or_else(|| unsuccessful(format!("ino {ino} unknown")))?;
    let Some(client) = &p.client else {
        return Err((
            STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE,
            "no credentials".into(),
        ));
    };
    if p.offline_hint() {
        return Err((
            STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE,
            "offline (recent network failure)".into(),
        ));
    }
    let drive = twake_core::drive_of(&node.feed);
    match transfer(p, t, client, drive, &node.id, size, node.md5.as_deref()) {
        Err(Stale(why)) => {
            // Changed on the server since the last pull: hydrated with the current content
            // (its size given to Cloud Files first), the engine's next pull updates the rest.
            let doc = client
                .file_meta(drive, &node.id)
                .and_then(|m| m.into_doc())
                .map_err(|e| unsuccessful(format!("{why}; reading the new version: {e}")))?;
            let new_size = doc.size.unwrap_or(0) as i64;
            t.restart(ident, new_size)
                .map_err(|e| unsuccessful(format!("{why}; restarting the hydration: {e}")))?;
            tracing::info!(
                id = node.id,
                old = size,
                new = new_size,
                "{why}: new version fetched"
            );
            match transfer(
                p,
                t,
                client,
                drive,
                &node.id,
                new_size,
                doc.md5sum.as_deref(),
            ) {
                Err(Stale(why)) => Err(unsuccessful(format!("changed again: {why}"))),
                Err(Failed(e)) => Err(e),
                Ok(n) => Ok(n),
            }
        }
        Err(Failed(e)) => Err(e),
        Ok(n) => Ok(n),
    }
}

/// Why a transfer did not finish.
enum TransferError {
    /// The server has another version than the placeholder: start again with it.
    Stale(String),
    Failed((NTSTATUS, String)),
}
use TransferError::{Failed, Stale};

/// Downloads `id` into the placeholder being hydrated (`size` bytes, content `md5` expected).
fn transfer(
    p: &Provider,
    t: &Transfer,
    client: &Client,
    drive: Option<&str>,
    id: &str,
    size: i64,
    md5: Option<&str>,
) -> Result<u64, TransferError> {
    let unsuccessful = |m: String| Failed((STATUS_CLOUD_FILE_UNSUCCESSFUL, m));
    let mut w = TransferWriter {
        t,
        p,
        total: size,
        offset: 0,
        buf: Vec::with_capacity(CHUNK),
        larger: false,
    };
    let res = client.download(drive, id, &mut w);
    if w.larger {
        return Err(Stale("larger on the server than the placeholder".into()));
    }
    match res {
        Ok(d) => {
            if let Some(expected) = md5
                && d.md5 != expected
            {
                return Err(Stale(format!(
                    "md5 mismatch: expected {expected}, got {}",
                    d.md5
                )));
            }
            if w.offset + w.buf.len() as i64 != size {
                return Err(Stale(format!(
                    "size mismatch: expected {size}, got {}",
                    w.offset + w.buf.len() as i64
                )));
            }
            let rest = std::mem::take(&mut w.buf);
            let off = w.offset;
            t.send(off, &rest, NTSTATUS(0))
                .map_err(|e| unsuccessful(format!("last chunk: {e}")))?;
            t.progress(size, size);
            Ok(d.size)
        }
        Err(e) if p.cancelled.lock().unwrap().contains(&t.transfer_key) => {
            Err(Failed((STATUS_CLOUD_FILE_REQUEST_CANCELED, e.to_string())))
        }
        // Network failure before any byte reached the file: the server is unreachable.
        Err(e) if e.is_network() && w.offset == 0 => {
            p.offline_since.store(now(), Ordering::Relaxed);
            Err(Failed((
                STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE,
                e.to_string(),
            )))
        }
        Err(e) => Err(unsuccessful(e.to_string())),
    }
}

unsafe extern "system" fn on_cancel_fetch_data(
    info: *const CF_CALLBACK_INFO,
    _params: *const CF_CALLBACK_PARAMETERS,
) {
    // SAFETY: valid structure for the duration of the callback.
    let info = unsafe { &*info };
    if let Some(p) = PROVIDER.get() {
        p.cancelled.lock().unwrap().insert(info.TransferKey);
    }
    tracing::info!(transfer_key = info.TransferKey, "hydration cancelled");
}

// ------------------------------------------------------------------ deletes and renames

/// Why a delete or rename asked by another process is refused (None: allowed).
fn refusal(p: &Provider, ino: Option<u64>, target_dir: Option<&std::path::Path>) -> Option<String> {
    let store = p.store.lock().unwrap();
    let node = ino.and_then(|i| store.node_by_ino(i).ok().flatten());
    if let Some(n) = &node {
        if n.id == twake_core::SHARED_DRIVES_DIR_ID {
            return Some("the « Drives partagés » folder stays where it is".into());
        }
        if n.parent_id.as_deref() == Some(twake_core::SHARED_DRIVES_DIR_ID) {
            return Some(format!(
                "« {} » is a shared drive: it cannot be deleted, renamed or moved",
                n.name
            ));
        }
        if store.is_read_only(n).unwrap_or(false) {
            return Some(format!(
                "« {} » is in a read-only shared drive or folder",
                n.name
            ));
        }
    }
    let dir = target_dir?;
    let lower = |x: &std::path::Path| x.to_string_lossy().trim_end_matches('\\').to_lowercase();
    if lower(dir) == lower(&p.root) {
        return None;
    }
    // The target folder: a placeholder (its identity is its row) inside the sync root.
    let dino = cf::placeholder_info(dir)
        .ok()
        .flatten()
        .and_then(|i| i.ino)?;
    let d = store.node_by_ino(dino).ok().flatten()?;
    if d.id == twake_core::SHARED_DRIVES_DIR_ID {
        // A drive root renamed in place is refused above; anything else moved in here is.
        return Some("nothing can be added to the « Drives partagés » folder".into());
    }
    if store.is_read_only(&d).unwrap_or(false) {
        return Some(format!(
            "« {} » is in a read-only shared drive or folder",
            d.name
        ));
    }
    None
}

/// True when the callback comes from this very process (the engine applying the server's
/// changes): never refused.
fn from_us(info: &CF_CALLBACK_INFO) -> bool {
    // SAFETY: ProcessInfo is null or valid for the callback (CF_CONNECT_FLAG_REQUIRE_PROCESS_INFO).
    let pid = unsafe { info.ProcessInfo.as_ref() }.map(|pi| pi.ProcessId);
    pid == Some(std::process::id())
}

fn ack(info: &CF_CALLBACK_INFO, kind: CF_OPERATION_TYPE, status: NTSTATUS) {
    let op = CF_OPERATION_INFO {
        StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
        Type: kind,
        ConnectionKey: info.ConnectionKey,
        TransferKey: info.TransferKey,
        CorrelationVector: std::ptr::null(),
        SyncStatus: std::ptr::null(),
        RequestKey: info.RequestKey,
    };
    let anon = if kind == CF_OPERATION_TYPE_ACK_DELETE {
        CF_OPERATION_PARAMETERS_0 {
            AckDelete: CF_OPERATION_PARAMETERS_0_7 {
                Flags: CF_OPERATION_ACK_DELETE_FLAG_NONE,
                CompletionStatus: status,
            },
        }
    } else {
        CF_OPERATION_PARAMETERS_0 {
            AckRename: CF_OPERATION_PARAMETERS_0_6 {
                Flags: CF_OPERATION_ACK_RENAME_FLAG_NONE,
                CompletionStatus: status,
            },
        }
    };
    let mut params = CF_OPERATION_PARAMETERS {
        ParamSize: (std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous)
            + std::mem::size_of::<CF_OPERATION_PARAMETERS_0_7>()) as u32,
        Anonymous: anon,
    };
    // SAFETY: structures fully initialized.
    if let Err(e) = unsafe { CfExecute(&op, &mut params) } {
        tracing::warn!("acknowledging a delete/rename: {e}");
    }
}

fn identity_ino(info: &CF_CALLBACK_INFO) -> Option<u64> {
    if info.FileIdentity.is_null() {
        return None;
    }
    // SAFETY: identity buffer described by the callback info.
    let ident = unsafe {
        std::slice::from_raw_parts(
            info.FileIdentity as *const u8,
            info.FileIdentityLength as usize,
        )
    };
    cf::parse_identity(ident)
}

unsafe extern "system" fn on_notify_delete(
    info: *const CF_CALLBACK_INFO,
    _params: *const CF_CALLBACK_PARAMETERS,
) {
    // SAFETY: valid for the duration of the callback.
    let info = unsafe { &*info };
    let verdict = match PROVIDER.get() {
        Some(p) if !from_us(info) => refusal(p, identity_ino(info), None),
        _ => None,
    };
    // SAFETY: NormalizedPath is a valid NUL-terminated string (or null).
    let path = unsafe { info.NormalizedPath.to_string() }.unwrap_or_default();
    match verdict {
        Some(why) => {
            tracing::warn!(path, "delete refused: {why}");
            ack(
                info,
                CF_OPERATION_TYPE_ACK_DELETE,
                STATUS_CLOUD_FILE_ACCESS_DENIED,
            );
        }
        None => ack(info, CF_OPERATION_TYPE_ACK_DELETE, NTSTATUS(0)),
    }
}

unsafe extern "system" fn on_notify_rename(
    info: *const CF_CALLBACK_INFO,
    params: *const CF_CALLBACK_PARAMETERS,
) {
    // SAFETY: valid for the duration of the callback.
    let (info, rn) = unsafe { (&*info, (*params).Anonymous.Rename) };
    // SAFETY: NUL-terminated strings (or null) valid for the callback.
    let (path, target, volume) = unsafe {
        (
            info.NormalizedPath.to_string().unwrap_or_default(),
            rn.TargetPath.to_string().unwrap_or_default(),
            info.VolumeDosName.to_string().unwrap_or_default(),
        )
    };
    let verdict = match PROVIDER.get() {
        Some(p) if !from_us(info) => {
            // Out of the sync root (e.g. to the Recycle Bin): a delete for us.
            let in_scope = rn.Flags.0 & CF_CALLBACK_RENAME_FLAG_TARGET_IN_SCOPE.0 != 0;
            let dir = in_scope
                .then(|| std::path::PathBuf::from(format!("{volume}{target}")))
                .and_then(|t| t.parent().map(|d| d.to_owned()));
            refusal(p, identity_ino(info), dir.as_deref())
        }
        _ => None,
    };
    match verdict {
        Some(why) => {
            tracing::warn!(path, target, "rename refused: {why}");
            ack(
                info,
                CF_OPERATION_TYPE_ACK_RENAME,
                STATUS_CLOUD_FILE_ACCESS_DENIED,
            );
        }
        None => ack(info, CF_OPERATION_TYPE_ACK_RENAME, NTSTATUS(0)),
    }
}

/// A placeholder opened for reading or writing was closed: its last use, for the eviction of
/// the least recently used contents (the "last opened" of the Linux cache).
unsafe extern "system" fn on_close_completion(
    info: *const CF_CALLBACK_INFO,
    _params: *const CF_CALLBACK_PARAMETERS,
) {
    // SAFETY: valid for the duration of the callback.
    let info = unsafe { &*info };
    if let (Some(p), Some(ino)) = (PROVIDER.get(), identity_ino(info)) {
        p.hydrated.used(ino, now());
    }
}
