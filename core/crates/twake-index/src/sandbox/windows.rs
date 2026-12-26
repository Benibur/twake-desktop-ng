//! Windows confinement of the extraction child: an AppContainer with no capability (no
//! network: neither Internet, nor private network, nor loopback; no access to the user's
//! files, only to what grants "ALL APPLICATION PACKAGES" or this container, such as the
//! system directories) inside a job object (memory, CPU time, one process, killed when the
//! service closes the job, no UI). The content comes through an inherited handle on its
//! standard input; it only inherits that handle and its two output pipes.
//!
//! The container profile (`TwakeDesktopNG.Extractor`) is created at the first use, in the
//! user's profile (removed by the uninstaller: `app/packaging/windows/installer.nsh`); the
//! container is granted read and execute on the program only.

use super::{Ended, Run, Sandbox};
use std::fs::File;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::sync::OnceLock;
use windows::Win32::Foundation::{
    ERROR_ALREADY_EXISTS, ERROR_SUCCESS, HANDLE, HANDLE_FLAG_INHERIT, HANDLE_FLAGS, HLOCAL,
    LocalFree, SetHandleInformation, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::Security::Authorization::{
    EXPLICIT_ACCESS_W, GRANT_ACCESS, GetNamedSecurityInfoW, SE_FILE_OBJECT, SetEntriesInAclW,
    SetNamedSecurityInfoW, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows::Win32::Security::Isolation::{
    CreateAppContainerProfile, DeriveAppContainerSidFromAppContainerName,
};
use windows::Win32::Security::{
    ACL, DACL_SECURITY_INFORMATION, NO_INHERITANCE, PSECURITY_DESCRIPTOR, PSID,
    SECURITY_CAPABILITIES,
};
use windows::Win32::Storage::FileSystem::{FILE_GENERIC_EXECUTE, FILE_GENERIC_READ};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
    JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOB_OBJECT_LIMIT_PROCESS_TIME, JOB_OBJECT_UILIMIT,
    JOBOBJECT_BASIC_UI_RESTRICTIONS, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectBasicUIRestrictions, JobObjectExtendedLimitInformation, SetInformationJobObject,
    TerminateJobObject,
};
use windows::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
    DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess,
    IDLE_PRIORITY_CLASS, InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
    PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    UpdateProcThreadAttribute, WaitForSingleObject,
};
use windows::core::{HRESULT, PCWSTR, PWSTR};

const CONTAINER: &str = "TwakeDesktopNG.Extractor";

fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
    s.encode_wide().chain(Some(0)).collect()
}

/// SID of the AppContainer (created at the first call, kept for the life of the process).
fn container_sid() -> Result<PSID, String> {
    static SID: OnceLock<Result<usize, String>> = OnceLock::new();
    SID.get_or_init(|| {
        let name = wide(CONTAINER.as_ref());
        let display = wide("Twake Desktop NG text extraction".as_ref());
        // SAFETY: NUL-terminated strings alive during the calls; the SID is never freed
        // (process lifetime).
        let sid = unsafe {
            match CreateAppContainerProfile(
                PCWSTR(name.as_ptr()),
                PCWSTR(display.as_ptr()),
                PCWSTR(display.as_ptr()),
                None,
            ) {
                Ok(sid) => sid,
                Err(e) if e.code() == HRESULT::from_win32(ERROR_ALREADY_EXISTS.0) => {
                    DeriveAppContainerSidFromAppContainerName(PCWSTR(name.as_ptr()))
                        .map_err(|e| format!("AppContainer: {e}"))?
                }
                Err(e) => return Err(format!("AppContainer: {e}")),
            }
        };
        Ok(sid.0 as usize)
    })
    .clone()
    .map(|p| PSID(p as *mut _))
}

/// Grants the container read and execute on `program` (once per program and process): an
/// AppContainer can only start an image it may read.
fn grant_program(program: &Path, sid: PSID) -> Result<(), String> {
    static DONE: OnceLock<std::sync::Mutex<Vec<std::path::PathBuf>>> = OnceLock::new();
    let done = DONE.get_or_init(Default::default);
    let mut done = done.lock().unwrap();
    if done.iter().any(|p| p == program) {
        return Ok(());
    }
    let path = wide(program.as_os_str());
    // SAFETY: valid NUL-terminated path; the descriptor and the new ACL are freed with
    // LocalFree; `old` points into the descriptor.
    unsafe {
        let mut old: *mut ACL = std::ptr::null_mut();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let r = GetNamedSecurityInfoW(
            PCWSTR(path.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut old),
            None,
            &mut sd,
        );
        if r != ERROR_SUCCESS {
            return Err(format!("read ACL of the extractor: {}", r.0));
        }
        let ea = EXPLICIT_ACCESS_W {
            grfAccessPermissions: (FILE_GENERIC_READ | FILE_GENERIC_EXECUTE).0,
            grfAccessMode: GRANT_ACCESS,
            grfInheritance: NO_INHERITANCE,
            Trustee: TRUSTEE_W {
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_UNKNOWN,
                ptstrName: PWSTR(sid.0 as *mut u16),
                ..Default::default()
            },
        };
        let mut new: *mut ACL = std::ptr::null_mut();
        let r = SetEntriesInAclW(Some(&[ea]), Some(old), &mut new);
        let r = if r == ERROR_SUCCESS {
            let r = SetNamedSecurityInfoW(
                PCWSTR(path.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(new),
                None,
            );
            LocalFree(Some(HLOCAL(new as *mut _)));
            r
        } else {
            r
        };
        LocalFree(Some(HLOCAL(sd.0)));
        if r != ERROR_SUCCESS {
            return Err(format!("grant the extractor to its container: {}", r.0));
        }
    }
    done.push(program.to_owned());
    Ok(())
}

/// Command line with the quoting `CommandLineToArgvW` (and the Rust runtime) undoes.
fn command_line(program: &Path, args: &[String]) -> Vec<u16> {
    let mut s = String::new();
    let mut push = |a: &str| {
        if !s.is_empty() {
            s.push(' ');
        }
        if !a.is_empty() && !a.contains([' ', '\t', '"']) {
            s.push_str(a);
            return;
        }
        s.push('"');
        let mut slashes = 0;
        for c in a.chars() {
            match c {
                '\\' => slashes += 1,
                '"' => {
                    s.extend(std::iter::repeat_n('\\', slashes * 2 + 1));
                    s.push('"');
                    slashes = 0;
                }
                c => {
                    s.extend(std::iter::repeat_n('\\', slashes));
                    s.push(c);
                    slashes = 0;
                }
            }
        }
        s.extend(std::iter::repeat_n('\\', slashes * 2));
        s.push('"');
    };
    push(&program.to_string_lossy());
    for a in args {
        push(a);
    }
    s.encode_utf16().chain(Some(0)).collect()
}

/// Environment of the child: the system and profile directories only (needed by the system
/// libraries, and by Windows to set up the container's own folders).
fn environment() -> Vec<u16> {
    const KEEP: &[&str] = &[
        "SystemRoot",
        "SystemDrive",
        "windir",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "TEMP",
        "TMP",
    ];
    let mut e: Vec<u16> = Vec::new();
    for k in KEEP {
        if let Some(v) = std::env::var_os(k) {
            e.extend(k.encode_utf16());
            e.push(u16::from(b'='));
            e.extend(v.encode_wide());
            e.push(0);
        }
    }
    e.push(0);
    e.push(0);
    e
}

fn handle(h: &impl AsRawHandle) -> HANDLE {
    HANDLE(h.as_raw_handle())
}

fn set_inherit(h: HANDLE, on: bool) -> Result<(), String> {
    let flags = if on {
        HANDLE_FLAG_INHERIT
    } else {
        HANDLE_FLAGS(0)
    };
    // SAFETY: valid handle owned by the caller.
    unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT.0, flags) }
        .map_err(|e| format!("handle: {e}"))
}

/// The job: killed when its handle closes (the service exits or this call returns), one
/// process, memory and CPU time limits, no UI.
fn job(sb: &Sandbox) -> Result<OwnedHandle, String> {
    // SAFETY: plain calls on a fresh job handle and valid structs.
    unsafe {
        let job = CreateJobObjectW(None, PCWSTR::null()).map_err(|e| format!("job: {e}"))?;
        let job = OwnedHandle::from_raw_handle(job.0);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
            | JOB_OBJECT_LIMIT_PROCESS_MEMORY
            | JOB_OBJECT_LIMIT_PROCESS_TIME
            | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        info.BasicLimitInformation.ActiveProcessLimit = 1;
        // In 100 ns units.
        info.BasicLimitInformation.PerProcessUserTimeLimit =
            ((sb.timeout.as_secs().max(1) + 1) * 10_000_000) as i64;
        info.ProcessMemoryLimit = sb.max_memory as usize;
        SetInformationJobObject(
            handle(&job),
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of_val(&info) as u32,
        )
        .map_err(|e| format!("job limits: {e}"))?;
        let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
            UIRestrictionsClass: JOB_OBJECT_UILIMIT(0xFF), // every JOB_OBJECT_UILIMIT_*
        };
        SetInformationJobObject(
            handle(&job),
            JobObjectBasicUIRestrictions,
            &ui as *const _ as *const _,
            std::mem::size_of_val(&ui) as u32,
        )
        .map_err(|e| format!("job UI limits: {e}"))?;
        Ok(job)
    }
}

/// Starts the child suspended in its AppContainer, puts it in `job`, resumes it. Returns its
/// process handle.
fn spawn(
    sb: &Sandbox,
    extra: &[String],
    stdin: &File,
    stdout: &std::io::PipeWriter,
    stderr: &std::io::PipeWriter,
    job: &OwnedHandle,
) -> Result<OwnedHandle, String> {
    let sid = container_sid()?;
    grant_program(&sb.program, sid)?;
    let mut args = sb.args.clone();
    args.extend_from_slice(extra);
    let mut cmdline = command_line(&sb.program, &args);
    let program = wide(sb.program.as_os_str());
    let env = environment();
    let inherited = [handle(stdin), handle(stdout), handle(stderr)];
    let mut caps = SECURITY_CAPABILITIES {
        AppContainerSid: sid,
        ..Default::default()
    };
    // SAFETY: the attribute list buffer outlives CreateProcessW and is deleted after; every
    // pointer given to it (capabilities, handle list) lives until then too.
    unsafe {
        let mut size = 0usize;
        let _ = InitializeProcThreadAttributeList(None, 2, None, &mut size);
        let mut buf = vec![0u8; size];
        let list = LPPROC_THREAD_ATTRIBUTE_LIST(buf.as_mut_ptr() as *mut _);
        InitializeProcThreadAttributeList(Some(list), 2, None, &mut size)
            .map_err(|e| format!("attributes: {e}"))?;
        let res = (|| {
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
                Some(&mut caps as *mut _ as *const _),
                std::mem::size_of::<SECURITY_CAPABILITIES>(),
                None,
                None,
            )
            .map_err(|e| format!("AppContainer attribute: {e}"))?;
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                Some(inherited.as_ptr() as *const _),
                std::mem::size_of_val(&inherited),
                None,
                None,
            )
            .map_err(|e| format!("handle list: {e}"))?;
            let mut si = STARTUPINFOEXW::default();
            si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
            si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            si.StartupInfo.hStdInput = inherited[0];
            si.StartupInfo.hStdOutput = inherited[1];
            si.StartupInfo.hStdError = inherited[2];
            si.lpAttributeList = list;
            // The handle list limits what this child inherits; the flag is set only around
            // the call so that no other child of the service inherits them.
            for h in inherited {
                set_inherit(h, true)?;
            }
            let mut pi = PROCESS_INFORMATION::default();
            let created = CreateProcessW(
                PCWSTR(program.as_ptr()),
                Some(PWSTR(cmdline.as_mut_ptr())),
                None,
                None,
                true,
                EXTENDED_STARTUPINFO_PRESENT
                    | CREATE_SUSPENDED
                    | CREATE_NO_WINDOW
                    | CREATE_UNICODE_ENVIRONMENT
                    | IDLE_PRIORITY_CLASS,
                Some(env.as_ptr() as *const _),
                PCWSTR::null(),
                &si.StartupInfo,
                &mut pi,
            );
            for h in inherited {
                let _ = set_inherit(h, false);
            }
            created.map_err(|e| format!("extractor: {e}"))?;
            let process = OwnedHandle::from_raw_handle(pi.hProcess.0);
            let thread = OwnedHandle::from_raw_handle(pi.hThread.0);
            if let Err(e) = AssignProcessToJobObject(handle(job), handle(&process)) {
                let _ = TerminateJobObject(handle(job), 1);
                let _ = windows::Win32::System::Threading::TerminateProcess(handle(&process), 1);
                return Err(format!("job: {e}"));
            }
            ResumeThread(handle(&thread));
            Ok(process)
        })();
        DeleteProcThreadAttributeList(list);
        res
    }
}

/// Runs the child confined (see the module).
pub fn run(sb: &Sandbox, extra: &[String], input: File, stdout_cap: u64) -> Result<Run, String> {
    let job = job(sb)?;
    let (out_r, out_w) = std::io::pipe().map_err(|e| format!("pipe: {e}"))?;
    let (err_r, err_w) = std::io::pipe().map_err(|e| format!("pipe: {e}"))?;
    let process = spawn(sb, extra, &input, &out_w, &err_w, &job)?;
    // Only the child holds the write ends now: the readers end with it.
    drop((out_w, err_w, input));
    let out = super::read_capped(out_r, stdout_cap);
    let err = super::read_capped(err_r, 4096);
    let ms = sb.timeout.as_millis().min(u32::MAX as u128 - 1) as u32;
    // SAFETY: valid process and job handles.
    let ended = unsafe {
        let w = WaitForSingleObject(handle(&process), ms);
        if w == WAIT_TIMEOUT {
            let _ = TerminateJobObject(handle(&job), 1);
            let _ = WaitForSingleObject(handle(&process), 5000);
            Ended::TimedOut
        } else if w == WAIT_OBJECT_0 {
            let mut code = 0u32;
            GetExitCodeProcess(handle(&process), &mut code)
                .map_err(|e| format!("extractor: {e}"))?;
            if code >= 0xC000_0000 {
                Ended::Killed(match code {
                    0xC000_0005 => "access violation".into(),
                    0xC000_0017 | 0xC000_012D => "out of memory".into(),
                    0xC000_0409 => "abort".into(),
                    0xC000_00FD => "stack overflow".into(),
                    c => format!("status {c:#x}"),
                })
            } else {
                Ended::Exited(code as i32)
            }
        } else {
            let _ = TerminateJobObject(handle(&job), 1);
            return Err("extractor: wait failed".into());
        }
    };
    drop(job);
    Ok(Run {
        ended,
        stdout: out.join().unwrap_or_default(),
        stderr: err.join().unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_line_quoting() {
        let s = |v: Vec<u16>| String::from_utf16_lossy(&v[..v.len() - 1]);
        assert_eq!(
            s(command_line(
                Path::new(r"C:\Program Files\x.exe"),
                &[
                    "extract".into(),
                    "a b".into(),
                    r#"q"x"#.into(),
                    r"d\".into(),
                    r"e f\".into(),
                    "".into()
                ]
            )),
            r#""C:\Program Files\x.exe" extract "a b" "q\"x" d\ "e f\\" """#
        );
    }
}
