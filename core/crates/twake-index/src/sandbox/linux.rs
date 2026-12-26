//! Linux confinement of the extraction child: resource limits and a seccomp filter set by the
//! service between `fork` and `exec`, then Landlock applied by the child to itself.

use super::{Ended, Run, Sandbox};
use std::fs::File;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Syscalls refused (`EPERM`) to the child: every way to reach the network, and every way to
/// act on another process (the service has the network). `io_uring` can open sockets
/// without the `socket` syscall: refused too.
const DENIED: &[libc::c_long] = &[
    libc::SYS_socket,
    libc::SYS_socketpair,
    libc::SYS_connect,
    libc::SYS_bind,
    libc::SYS_listen,
    libc::SYS_accept,
    libc::SYS_accept4,
    libc::SYS_sendto,
    libc::SYS_sendmsg,
    libc::SYS_sendmmsg,
    libc::SYS_io_uring_setup,
    libc::SYS_io_uring_enter,
    libc::SYS_io_uring_register,
    libc::SYS_ptrace,
    libc::SYS_process_vm_readv,
    libc::SYS_process_vm_writev,
    libc::SYS_pidfd_getfd,
];

/// Syscalls refused to the child so that it cannot start another process (a grandchild
/// would escape the timeout and keep the output pipes open). `clone` stays allowed for
/// threads only (`CLONE_THREAD`); `clone3`, whose flags are out of reach of the filter, fails
/// with `ENOSYS` so that the C library falls back to `clone`.
#[cfg(target_arch = "x86_64")]
const NO_PROCESS: &[libc::c_long] = &[libc::SYS_fork, libc::SYS_vfork];
#[cfg(target_arch = "aarch64")]
const NO_PROCESS: &[libc::c_long] = &[];

#[cfg(target_arch = "x86_64")]
const AUDIT_ARCH: u32 = 0xC000_003E; // AUDIT_ARCH_X86_64
#[cfg(target_arch = "aarch64")]
const AUDIT_ARCH: u32 = 0xC000_00B7; // AUDIT_ARCH_AARCH64

const BPF_LD_W_ABS: u16 = 0x20; // BPF_LD | BPF_W | BPF_ABS
const BPF_JEQ_K: u16 = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
const BPF_JGE_K: u16 = 0x35; // BPF_JMP | BPF_JGE | BPF_K
const BPF_JSET_K: u16 = 0x45; // BPF_JMP | BPF_JSET | BPF_K
const BPF_RET_K: u16 = 0x06; // BPF_RET | BPF_K
const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;
const SECCOMP_RET_ERRNO: u32 = 0x0005_0000;
const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
/// Offsets in `struct seccomp_data` (little-endian: low half of the first argument at 16).
const DATA_NR: u32 = 0;
const DATA_ARCH: u32 = 4;
const DATA_ARG0_LOW: u32 = 16;
const CLONE_THREAD: u32 = 0x0001_0000;

/// Jump target of the filter, resolved by [`seccomp_filter`].
#[derive(Clone, Copy, PartialEq)]
enum To {
    Next,
    Allow,
    Deny,
    NoSys,
    Kill,
}

/// The seccomp program: another architecture (32-bit compatibility calls) or the x32 ABI is
/// killed; a [`DENIED`] or [`NO_PROCESS`] syscall fails with `EPERM`, `clone` without
/// `CLONE_THREAD` too, `clone3` with `ENOSYS`; everything else is allowed.
pub fn seccomp_filter() -> Vec<libc::sock_filter> {
    let mut prog: Vec<(u16, u32, To, To)> = vec![
        (BPF_LD_W_ABS, DATA_ARCH, To::Next, To::Next),
        (BPF_JEQ_K, AUDIT_ARCH, To::Next, To::Kill),
        (BPF_LD_W_ABS, DATA_NR, To::Next, To::Next),
    ];
    if cfg!(target_arch = "x86_64") {
        prog.push((BPF_JGE_K, 0x4000_0000, To::Kill, To::Next)); // __X32_SYSCALL_BIT
    }
    for &nr in DENIED.iter().chain(NO_PROCESS) {
        prog.push((BPF_JEQ_K, nr as u32, To::Deny, To::Next));
    }
    prog.push((BPF_JEQ_K, libc::SYS_clone3 as u32, To::NoSys, To::Next));
    prog.push((BPF_JEQ_K, libc::SYS_clone as u32, To::Next, To::Allow));
    prog.push((BPF_LD_W_ABS, DATA_ARG0_LOW, To::Next, To::Next));
    prog.push((BPF_JSET_K, CLONE_THREAD, To::Allow, To::Deny));
    let allow = prog.len();
    let target = |t: To| match t {
        To::Allow => allow,
        To::Deny => allow + 1,
        To::NoSys => allow + 2,
        To::Kill => allow + 3,
        To::Next => unreachable!(),
    };
    let mut f: Vec<libc::sock_filter> = prog
        .iter()
        .enumerate()
        .map(|(i, &(code, k, jt, jf))| {
            let off = |t: To| match t {
                To::Next => 0,
                t => (target(t) - i - 1) as u8,
            };
            libc::sock_filter {
                code,
                jt: off(jt),
                jf: off(jf),
                k,
            }
        })
        .collect();
    let ret = |k| libc::sock_filter {
        code: BPF_RET_K,
        jt: 0,
        jf: 0,
        k,
    };
    f.push(ret(SECCOMP_RET_ALLOW));
    f.push(ret(SECCOMP_RET_ERRNO | libc::EPERM as u32));
    f.push(ret(SECCOMP_RET_ERRNO | libc::ENOSYS as u32));
    f.push(ret(SECCOMP_RET_KILL_PROCESS));
    f
}

/// Runs the child: limits and seccomp filter installed between `fork` and `exec`.
pub fn run(sb: &Sandbox, extra: &[String], input: File, stdout_cap: u64) -> Result<Run, String> {
    use std::os::unix::process::CommandExt;
    let filter = seccomp_filter();
    let mut cmd = Command::new(&sb.program);
    cmd.args(&sb.args)
        .args(extra)
        .env_clear()
        .env("RUST_BACKTRACE", "0")
        .stdin(Stdio::from(input))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mem = sb.max_memory;
    let cpu = sb.timeout.as_secs().max(1) + 1;
    // SAFETY: only async-signal-safe calls (setrlimit, setpriority, prctl, syscall) between
    // fork and exec; the filter was built before the fork.
    unsafe {
        cmd.pre_exec(move || {
            limit_child(mem, cpu);
            install_filter(&filter)
        });
    }
    let mut child = cmd.spawn().map_err(|e| format!("extractor: {e}"))?;
    let out = super::read_capped(child.stdout.take().expect("piped"), stdout_cap);
    let err = super::read_capped(child.stderr.take().expect("piped"), 4096);
    let started = Instant::now();
    // Most children end within a few milliseconds: poll often at first, then less.
    let mut nap = Duration::from_micros(200);
    let ended = loop {
        match child.try_wait() {
            Ok(Some(s)) => {
                use std::os::unix::process::ExitStatusExt;
                break match (s.code(), s.signal()) {
                    (Some(c), _) => Ended::Exited(c),
                    (None, sig) => Ended::Killed(signal_name(sig)),
                };
            }
            Ok(None) if started.elapsed() > sb.timeout => {
                let _ = child.kill();
                let _ = child.wait();
                break Ended::TimedOut;
            }
            Ok(None) => {
                std::thread::sleep(nap);
                nap = (nap * 2).min(Duration::from_millis(20));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("extractor: {e}"));
            }
        }
    };
    Ok(Run {
        ended,
        stdout: out.join().unwrap_or_default(),
        stderr: err.join().unwrap_or_default(),
    })
}

fn signal_name(sig: Option<i32>) -> String {
    match sig {
        Some(libc::SIGKILL) => "SIGKILL: memory or CPU limit".into(),
        Some(libc::SIGXCPU) => "SIGXCPU: CPU limit".into(),
        Some(libc::SIGSEGV) => "SIGSEGV".into(),
        Some(libc::SIGSYS) => "SIGSYS: forbidden system call".into(),
        Some(libc::SIGABRT) => "SIGABRT: out of memory or abort".into(),
        Some(n) => format!("signal {n}"),
        None => "unknown".into(),
    }
}

/// Limits applied in the child, between fork and exec.
fn limit_child(mem: u64, cpu: u64) {
    let set = |res, v: u64| {
        let r = libc::rlimit {
            rlim_cur: v as libc::rlim_t,
            rlim_max: v as libc::rlim_t,
        };
        // SAFETY: plain syscall on a valid struct.
        unsafe { libc::setrlimit(res, &r) };
    };
    set(libc::RLIMIT_AS, mem);
    set(libc::RLIMIT_CPU, cpu);
    set(libc::RLIMIT_FSIZE, 0);
    set(libc::RLIMIT_CORE, 0);
    set(libc::RLIMIT_NOFILE, 32);
    // SAFETY: plain syscalls.
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 19);
        libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
    }
    set_io_idle();
}

/// No new privileges (required by seccomp for an unprivileged process), every inherited
/// descriptor beyond 0-2 closed at `exec`, then the filter. An error aborts the spawn: the
/// child never runs unfiltered.
fn install_filter(filter: &[libc::sock_filter]) -> std::io::Result<()> {
    const CLOSE_RANGE_CLOEXEC: libc::c_uint = 1 << 2;
    // SAFETY: plain syscalls; `prog` points to `filter`, alive during the call.
    unsafe {
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            return Err(std::io::Error::last_os_error());
        }
        // Linux 5.11+; on older kernels, Rust's own descriptors are close-on-exec anyway.
        libc::syscall(
            libc::SYS_close_range,
            3 as libc::c_uint,
            libc::c_uint::MAX,
            CLOSE_RANGE_CLOEXEC,
        );
        let prog = libc::sock_fprog {
            len: filter.len() as libc::c_ushort,
            filter: filter.as_ptr() as *mut libc::sock_filter,
        };
        if libc::prctl(
            libc::PR_SET_SECCOMP,
            libc::SECCOMP_MODE_FILTER as libc::c_ulong,
            &prog as *const libc::sock_fprog as libc::c_ulong,
        ) != 0
        {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

/// I/O priority "idle" for the calling thread or process: reads only when the disk is
/// otherwise unused.
pub fn set_io_idle() {
    const IOPRIO_WHO_PROCESS: libc::c_long = 1;
    const IOPRIO_CLASS_IDLE: libc::c_long = 3;
    // SAFETY: plain syscall (0 = the calling thread).
    unsafe {
        libc::syscall(
            libc::SYS_ioprio_set,
            IOPRIO_WHO_PROCESS,
            0 as libc::c_long,
            IOPRIO_CLASS_IDLE << 13,
        );
    }
}

/// `struct landlock_ruleset_attr` (its size grows with the ABI).
#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
    handled_access_net: u64,
    scoped: u64,
}

const LANDLOCK_CREATE_RULESET_VERSION: libc::c_uint = 1;

/// Landlock ABI version of the running kernel, `None` if Landlock is unavailable.
pub fn landlock_abi() -> Option<u32> {
    // SAFETY: plain syscall, no attribute (version query).
    let v = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<RulesetAttr>(),
            0 as libc::size_t,
            LANDLOCK_CREATE_RULESET_VERSION,
        )
    };
    (v >= 1).then_some(v as u32)
}

/// Landlock with no rule on the calling process: every file access right the kernel knows is
/// handled and none is granted (no file can be opened, read, written or executed), TCP bind
/// and connect are refused (ABI 4+), abstract Unix sockets and signals outside the process are
/// refused (ABI 6+). Already open descriptors (stdin, stdout, stderr) keep working.
/// `Ok` without doing anything when Landlock is unavailable.
pub fn restrict_self() -> Result<(), String> {
    let Some(abi) = landlock_abi() else {
        return Ok(());
    };
    let mut fs: u64 = (1 << 13) - 1; // ABI 1: EXECUTE … MAKE_SYM
    if abi >= 2 {
        fs |= 1 << 13; // REFER
    }
    if abi >= 3 {
        fs |= 1 << 14; // TRUNCATE
    }
    if abi >= 5 {
        fs |= 1 << 15; // IOCTL_DEV
    }
    let attr = RulesetAttr {
        handled_access_fs: fs,
        handled_access_net: if abi >= 4 { 0b11 } else { 0 }, // BIND_TCP | CONNECT_TCP
        scoped: if abi >= 6 { 0b11 } else { 0 },             // ABSTRACT_UNIX_SOCKET | SIGNAL
    };
    let size: libc::size_t = match abi {
        1..=3 => 8,
        4 | 5 => 16,
        _ => 24,
    };
    // SAFETY: plain syscalls on a valid struct of at least `size` bytes; the ruleset
    // descriptor is closed below.
    unsafe {
        let fd = libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &attr as *const RulesetAttr,
            size,
            0 as libc::c_uint,
        );
        if fd < 0 {
            return Err(format!(
                "landlock ruleset: {}",
                std::io::Error::last_os_error()
            ));
        }
        let fd = fd as libc::c_int;
        let ok = libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0
            && libc::syscall(libc::SYS_landlock_restrict_self, fd, 0 as libc::c_uint) == 0;
        let e = std::io::Error::last_os_error();
        libc::close(fd);
        if !ok {
            return Err(format!("landlock: {e}"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs the filter like the kernel does, on (arch, nr, arg0).
    fn eval(f: &[libc::sock_filter], arch: u32, nr: u32, arg0: u32) -> u32 {
        let (mut pc, mut acc) = (0usize, 0u32);
        loop {
            let i = f[pc];
            match i.code {
                BPF_LD_W_ABS => {
                    acc = match i.k {
                        DATA_NR => nr,
                        DATA_ARCH => arch,
                        DATA_ARG0_LOW => arg0,
                        k => panic!("load {k}"),
                    }
                }
                BPF_RET_K => return i.k,
                code => {
                    let hit = match code {
                        BPF_JEQ_K => acc == i.k,
                        BPF_JGE_K => acc >= i.k,
                        BPF_JSET_K => acc & i.k != 0,
                        c => panic!("op {c}"),
                    };
                    pc += (if hit { i.jt } else { i.jf }) as usize;
                }
            }
            pc += 1;
        }
    }

    #[test]
    fn filter_decisions() {
        let f = seccomp_filter();
        let run = |nr: libc::c_long, a: u32| eval(&f, AUDIT_ARCH, nr as u32, a);
        let eperm = SECCOMP_RET_ERRNO | libc::EPERM as u32;
        for &nr in DENIED.iter().chain(NO_PROCESS) {
            assert_eq!(run(nr, 0), eperm, "syscall {nr}");
        }
        assert_eq!(run(libc::SYS_read, 0), SECCOMP_RET_ALLOW);
        assert_eq!(run(libc::SYS_execve, 0), SECCOMP_RET_ALLOW);
        assert_eq!(
            run(libc::SYS_clone, CLONE_THREAD | 0x3d0f00),
            SECCOMP_RET_ALLOW
        );
        assert_eq!(run(libc::SYS_clone, 0x0100_0011), eperm); // fork-like (SIGCHLD)
        assert_eq!(
            run(libc::SYS_clone3, 0),
            SECCOMP_RET_ERRNO | libc::ENOSYS as u32
        );
        assert_eq!(eval(&f, 0x4000_0003, 1, 0), SECCOMP_RET_KILL_PROCESS); // i386
        #[cfg(target_arch = "x86_64")]
        assert_eq!(
            eval(&f, AUDIT_ARCH, 0x4000_0029, 0),
            SECCOMP_RET_KILL_PROCESS
        ); // x32
    }
}
