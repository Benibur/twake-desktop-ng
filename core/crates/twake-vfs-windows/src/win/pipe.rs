//! Named pipe transport of the local JSON-RPC API (the Windows counterpart of the Unix socket
//! of `twake-sync`), plus the single-instance guard of the service.
//!
//! - **Current user only**: the pipe's DACL grants access to the user's SID (and SYSTEM)
//!   only, remote clients are rejected (`PIPE_REJECT_REMOTE_CLIENTS`).
//! - **No squatting**: the first instance is created with `FILE_FLAG_FIRST_PIPE_INSTANCE`
//!   (fails if anyone else already owns the name), and the name actually used is written to
//!   `<data-dir>\twake-sync.pipe` (in `%LOCALAPPDATA%`, readable by the user only): clients
//!   (the app, `twake-vfs rpc`) read the name there and so always reach this process.
//! - Byte mode, one JSON object per line in each direction, like the Unix socket.

use anyhow::{Context, Result, bail};
use std::fs::File;
use std::os::windows::io::FromRawHandle;
use std::path::{Path, PathBuf};
use windows::Win32::Foundation::{
    ERROR_ALREADY_EXISTS, ERROR_PIPE_CONNECTED, GetLastError, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
    LocalFree,
};
use windows::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows::Win32::System::Threading::CreateMutexW;
use windows::core::PCWSTR;

/// File holding the name of the service's pipe.
pub fn name_file(data_dir: &Path) -> PathBuf {
    data_dir.join("twake-sync.pipe")
}

/// Security descriptor "current user + SYSTEM, full access; nobody else", owned.
struct Sd(PSECURITY_DESCRIPTOR);
impl Drop for Sd {
    fn drop(&mut self) {
        // SAFETY: allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        unsafe {
            let _ = LocalFree(Some(HLOCAL(self.0.0)));
        }
    }
}
// SAFETY: the descriptor is immutable once built, only read by CreateNamedPipeW.
unsafe impl Send for Sd {}

fn user_only_sd() -> Result<Sd> {
    let sid = super::cf::user_sid()?;
    // P: protected (no inherited ACEs); GA: generic all.
    let sddl = super::cf::wide(&format!("D:P(A;;GA;;;{sid})(A;;GA;;;SY)"));
    let mut sd = PSECURITY_DESCRIPTOR::default();
    // SAFETY: valid NUL-terminated SDDL; the descriptor is freed by `Sd`.
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
    }
    .context("security descriptor of the pipe")?;
    Ok(Sd(sd))
}

fn create_instance(name: &[u16], sd: &Sd, first: bool) -> Result<HANDLE> {
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0.0,
        bInheritHandle: false.into(),
    };
    let mut mode = PIPE_ACCESS_DUPLEX;
    if first {
        mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
    }
    // SAFETY: valid name and security attributes for the duration of the call.
    let h = unsafe {
        CreateNamedPipeW(
            PCWSTR(name.as_ptr()),
            mode,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            64 * 1024,
            64 * 1024,
            0,
            Some(&sa),
        )
    };
    if h == INVALID_HANDLE_VALUE || h.is_invalid() {
        // SAFETY: plain thread-local error read.
        let e = unsafe { GetLastError() };
        bail!("CreateNamedPipeW: {e:?}");
    }
    Ok(h)
}

/// Creates the pipe, publishes its name in `<data-dir>\twake-sync.pipe`, then accepts
/// connections forever on a background thread; each connection is handed to `on_conn` (on its
/// own thread) as a `File` (Read + Write). Returns the pipe name.
pub fn serve(data_dir: &Path, on_conn: impl Fn(File) + Send + Sync + 'static) -> Result<String> {
    let sd = user_only_sd()?;
    let sid = super::cf::user_sid()?;
    let mut chosen = None;
    for attempt in 0..16 {
        let name = format!(
            "\\\\.\\pipe\\twake-desktop-ng.{sid}.{}{}",
            std::process::id(),
            if attempt == 0 {
                String::new()
            } else {
                format!(".{attempt}")
            }
        );
        let w = super::cf::wide(&name);
        match create_instance(&w, &sd, true) {
            Ok(h) => {
                chosen = Some((name, w, h));
                break;
            }
            Err(e) => tracing::warn!("pipe {name}: {e:#} (taken? trying another name)"),
        }
    }
    let Some((name, wname, first)) = chosen else {
        bail!("no pipe could be created");
    };
    let file = name_file(data_dir);
    let tmp = file.with_extension("pipe.tmp");
    std::fs::write(&tmp, &name).with_context(|| format!("{}", tmp.display()))?;
    std::fs::rename(&tmp, &file).with_context(|| format!("{}", file.display()))?;
    tracing::info!(pipe = name, "JSON-RPC API listening");
    let on_conn = std::sync::Arc::new(on_conn);
    // HANDLE is not Send: pass the raw value.
    let first_raw = first.0 as usize;
    std::thread::Builder::new()
        .name("rpc".into())
        .spawn(move || {
            let mut next = Some(HANDLE(first_raw as *mut _));
            loop {
                let h = match next.take() {
                    Some(h) => h,
                    None => match create_instance(&wname, &sd, false) {
                        Ok(h) => h,
                        Err(e) => {
                            tracing::error!("{e:#}");
                            std::thread::sleep(std::time::Duration::from_secs(1));
                            continue;
                        }
                    },
                };
                // SAFETY: valid pipe handle; blocks until a client connects.
                let r = unsafe { ConnectNamedPipe(h, None) };
                // SAFETY: the handle is owned by the File from now on (closed on drop).
                let conn = unsafe { File::from_raw_handle(h.0) };
                if let Err(e) = r
                    && e.code() != ERROR_PIPE_CONNECTED.to_hresult()
                {
                    tracing::debug!("ConnectNamedPipe: {e}");
                    continue;
                }
                let cb = on_conn.clone();
                std::thread::spawn(move || cb(conn));
            }
        })?;
    Ok(name)
}

/// Opens a client connection to the running service (name read from the data dir).
pub fn connect(data_dir: &Path) -> Result<File> {
    let file = name_file(data_dir);
    let name = std::fs::read_to_string(&file)
        .with_context(|| format!("{} (service not started?)", file.display()))?;
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(name.trim())
        .with_context(|| {
            format!(
                "cannot connect to {} : is the service running?",
                name.trim()
            )
        })
}

/// Single instance per user session (and per data folder when `scope`, an explicit
/// `--data-dir`, is given): a named mutex held for the life of the process.
/// Returns false if another `twake-vfs run` already holds it.
pub fn single_instance(scope: Option<&str>) -> Result<bool> {
    let sid = super::cf::user_sid()?;
    let suffix = match scope {
        // Mutex names may not hold backslashes: a hash of the folder.
        Some(s) => format!(".{:x}", fnv1a(s)),
        None => String::new(),
    };
    let name = super::cf::wide(&format!("Local\\TwakeDesktopNG.sync.{sid}{suffix}"));
    // SAFETY: valid name. The handle is never closed: the mutex is held until the process exits.
    let _held =
        unsafe { CreateMutexW(None, true, PCWSTR(name.as_ptr())) }.context("CreateMutexW")?;
    // SAFETY: plain thread-local error read, right after the call.
    let existed = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    Ok(!existed)
}

/// FNV-1a hash of a string (stable, only used to name a mutex).
fn fnv1a(s: &str) -> u64 {
    s.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| {
        (h ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3)
    })
}
