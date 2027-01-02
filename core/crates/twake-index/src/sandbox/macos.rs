//! macOS confinement of the extraction child: the sandbox of the system (« Seatbelt »), that the
//! child applies to itself before it reads anything. The service watches its memory: macOS has
//! no limit for it (`RLIMIT_AS` and `RLIMIT_DATA` are refused below hundreds of gibibytes, the
//! system reserves as much in every process).

use super::{Run, Sandbox, unix};
use std::ffi::{CStr, c_char, c_int};
use std::fs::File;
use std::process::{Command, Stdio};

/// Refuses all the sandbox knows of: opening, creating or listing a file, connecting, sending or
/// listening, starting a process, signalling or reading another one, asking a service of the
/// system (some download for others, or give the clipboard). What is already open keeps working:
/// the three standard streams. The default leaves out what macOS tells of the other processes,
/// the arguments they were started with among it.
const PROFILE: &CStr = c"(version 1)(deny default)(deny process-info*)";

/// Seconds of processor. The service kills the child long before; this is for one it left behind.
const CPU_S: libc::rlim_t = 60;

// `<sandbox.h>`. Deprecated in favour of the App Sandbox, which is given to a whole program when it
// is signed, with a folder of its own: it cannot refuse everything to one process of the service.
// Chromium and Firefox confine their processes with this one.
unsafe extern "C" {
    fn sandbox_init(profile: *const c_char, flags: u64, error: *mut *mut c_char) -> c_int;
    fn sandbox_free_error(error: *mut c_char);
}

// `<sys/resource.h>`
unsafe extern "C" {
    fn setiopolicy_np(kind: c_int, scope: c_int, policy: c_int) -> c_int;
}
const IOPOL_TYPE_DISK: c_int = 0;
const IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES: c_int = 3;
const IOPOL_SCOPE_THREAD: c_int = 1;
const IOPOL_UTILITY: c_int = 4;
const IOPOL_MATERIALIZE_DATALESS_FILES_OFF: c_int = 1;

/// Runs the child. It inherits nothing but its three streams, and limits itself
/// ([`restrict_self`]).
pub fn run(sb: &Sandbox, extra: &[String], input: File, stdout_cap: u64) -> Result<Run, String> {
    let child = Command::new(&sb.program)
        .args(&sb.args)
        .args(extra)
        .env_clear()
        .env("RUST_BACKTRACE", "0")
        .stdin(Stdio::from(input))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("extractor: {e}"))?;
    unix::wait(child, sb, stdout_cap, |pid| footprint(pid) > sb.max_memory)
}

/// Memory of the process `pid`, as the Activity Monitor counts it; 0 once it has ended.
fn footprint(pid: u32) -> u64 {
    // SAFETY: a struct of integers, that the call fills in when it succeeds.
    unsafe {
        let mut usage: libc::rusage_info_v0 = std::mem::zeroed();
        let to = (&raw mut usage).cast();
        match libc::proc_pid_rusage(pid as c_int, libc::RUSAGE_INFO_V0, to) {
            0 => usage.ri_phys_footprint,
            _ => 0,
        }
    }
}

/// The calling thread reads the disk after those the user waits for, and never has a content
/// downloaded ([`never_download`]).
pub fn set_io_idle() {
    // SAFETY: plain system call.
    unsafe { setiopolicy_np(IOPOL_TYPE_DISK, IOPOL_SCOPE_THREAD, IOPOL_UTILITY) };
    never_download();
}

/// For the calling thread, reading a file whose content is not on this Mac fails (`EDEADLK`)
/// instead of having it downloaded.
pub fn never_download() {
    // SAFETY: plain system call.
    unsafe {
        setiopolicy_np(
            IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES,
            IOPOL_SCOPE_THREAD,
            IOPOL_MATERIALIZE_DATALESS_FILES_OFF,
        )
    };
}

/// Limits, then the sandbox, on the calling process.
pub fn restrict_self() -> Result<(), String> {
    close_inherited().map_err(|e| format!("inherited descriptors: {e}"))?;
    limit_self();
    set_io_idle();
    let mut error: *mut c_char = std::ptr::null_mut();
    // SAFETY: a valid C string, and an error to free when there is one.
    unsafe {
        if sandbox_init(PROFILE.as_ptr(), 0, &mut error) == 0 {
            return Ok(());
        }
        if error.is_null() {
            return Err(format!("sandbox: {}", std::io::Error::last_os_error()));
        }
        let why = CStr::from_ptr(error).to_string_lossy().into_owned();
        sandbox_free_error(error);
        Err(format!("sandbox: {why}"))
    }
}

/// Closes what the service may have left open to the child: a connection it was opening just when
/// it started the child, not marked yet as its own.
fn close_inherited() -> std::io::Result<()> {
    let open: Vec<c_int> = std::fs::read_dir("/dev/fd")?
        .filter_map(|f| f.ok()?.file_name().to_str()?.parse().ok())
        .collect();
    for fd in open.into_iter().filter(|&fd| fd > 2) {
        // SAFETY: nothing of this process uses it, which only just started; the descriptor of the
        // listing itself is closed already.
        unsafe { libc::close(fd) };
    }
    Ok(())
}

fn limit_self() {
    let set = |resource, v: libc::rlim_t| {
        let r = libc::rlimit {
            rlim_cur: v,
            rlim_max: v,
        };
        // SAFETY: plain system call on a valid struct.
        unsafe { libc::setrlimit(resource, &r) };
    };
    set(libc::RLIMIT_CPU, CPU_S);
    set(libc::RLIMIT_FSIZE, 0);
    set(libc::RLIMIT_CORE, 0);
    set(libc::RLIMIT_NOFILE, 32);
    // SAFETY: plain system call.
    unsafe { libc::setpriority(libc::PRIO_PROCESS, 0, 19) };
}
