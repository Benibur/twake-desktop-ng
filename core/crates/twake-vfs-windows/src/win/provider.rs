//! Cloud Files callbacks: FETCH_DATA streams the download of a placeholder from Twake
//! (hydration on open), CANCEL_FETCH_DATA aborts it.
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
    NTSTATUS, STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE, STATUS_CLOUD_FILE_REQUEST_CANCELED,
    STATUS_CLOUD_FILE_UNSUCCESSFUL,
};
use windows::Win32::Storage::CloudFilters::*;
use windows::core::PCWSTR;

const CHUNK: usize = 1 << 20;
/// A network failure seen less than this long ago makes reads fail at once.
const OFFLINE_HINT_SECS: i64 = 10;

pub struct Provider {
    pub client: Option<Arc<Client>>,
    pub store: Mutex<Store>,
    /// Unix time of the last network failure (0: online).
    pub offline_since: Arc<AtomicI64>,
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
    pub fn install(client: Option<Arc<Client>>, store: Store, offline_since: Arc<AtomicI64>) {
        let _ = PROVIDER.set(Provider {
            client,
            store: Mutex::new(store),
            offline_since,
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
    let mut w = TransferWriter {
        t,
        p,
        total: size,
        offset: 0,
        buf: Vec::with_capacity(CHUNK),
    };
    let res = client.download(None, &node.id, &mut w);
    match res {
        Ok(d) => {
            if let Some(expected) = &node.md5
                && &d.md5 != expected
            {
                return Err(unsuccessful(format!(
                    "md5 mismatch: expected {expected}, got {}",
                    d.md5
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
            Err((STATUS_CLOUD_FILE_REQUEST_CANCELED, e.to_string()))
        }
        // Network failure before any byte reached the file: the server is unreachable.
        Err(e) if e.is_network() && w.offset == 0 => {
            p.offline_since.store(now(), Ordering::Relaxed);
            Err((STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE, e.to_string()))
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
