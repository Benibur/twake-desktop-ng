//! Extraction in a child process (S2): the service's own binary, run with a hidden subcommand
//! (`twake-sync extract <format> <path>`), so that a malformed file that makes a parser loop,
//! eat memory or crash only costs that child.
//!
//! Limits of the child (Unix): address space ([`Sandbox::max_memory`]), CPU time, no file
//! written (`RLIMIT_FSIZE` 0), few descriptors, no core dump, no new privileges, lowest CPU and
//! I/O priority, killed with the service. A wall-clock timeout kills it too; its output is read
//! up to the text limit only.
//!
//! Plain text (`Format::Text`) is not sent here: it is only decoded, with a bounded read, in
//! the indexer itself (a process per small text file would cost more than the reading).
//!
//! Protocol: the child writes one byte (`C` complete, `T` truncated) then the UTF-8 text on its
//! stdout and exits 0; on an error it writes the message on stderr and exits 3.
//!
//! Not yet (separate review, question Q4 of `points/index-plein-texte.md`): no network for the
//! child (empty network namespace, else a seccomp filter refusing sockets), Windows job object.

use crate::extract::{self, Extracted, Format, Limits};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Exit code of the child on an extraction error.
const EXIT_ERROR: i32 = 3;

#[derive(Debug, Clone)]
pub struct Sandbox {
    /// Program and leading arguments of the child (`[current_exe, "extract"]`).
    pub program: PathBuf,
    pub args: Vec<String>,
    pub timeout: Duration,
    pub max_memory: u64,
    pub limits: Limits,
}

impl Sandbox {
    /// The current executable with subcommand `extract`.
    pub fn current_exe() -> std::io::Result<Self> {
        Ok(Self {
            program: std::env::current_exe()?,
            args: vec!["extract".into()],
            timeout: Duration::from_secs(10),
            max_memory: 1024 * 1024 * 1024,
            limits: Limits::default(),
        })
    }

    /// Extracts the text of `path` in a child process.
    pub fn extract(&self, path: &Path, format: Format) -> Result<Extracted, String> {
        let mut cmd = Command::new(&self.program);
        cmd.args(&self.args)
            .arg(format.name())
            .arg(path)
            .arg(self.limits.max_text.to_string())
            .arg(self.limits.max_input.to_string())
            .arg(self.limits.max_unzipped.to_string())
            .env_clear()
            .env("RUST_BACKTRACE", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            let mem = self.max_memory;
            let cpu = self.timeout.as_secs().max(1) + 1;
            // SAFETY: only async-signal-safe calls (setrlimit, setpriority, prctl, syscall)
            // between fork and exec.
            unsafe {
                cmd.pre_exec(move || {
                    limit_child(mem, cpu);
                    Ok(())
                });
            }
        }
        let mut child = cmd.spawn().map_err(|e| format!("extractor: {e}"))?;
        let mut stdout = child.stdout.take().expect("piped");
        let mut stderr = child.stderr.take().expect("piped");
        let cap = self.limits.max_text as u64 + 16;
        let reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = (&mut stdout).take(cap).read_to_end(&mut buf);
            // Drain the rest (a child writing more than announced must not block on the pipe).
            let _ = std::io::copy(&mut stdout, &mut std::io::sink());
            buf
        });
        let err_reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = (&mut stderr).take(4096).read_to_end(&mut buf);
            let _ = std::io::copy(&mut stderr, &mut std::io::sink());
            buf
        });
        let started = Instant::now();
        // Most children end within a few milliseconds: poll often at first, then less.
        let mut nap = Duration::from_micros(200);
        let status = loop {
            match child.try_wait() {
                Ok(Some(s)) => break Some(s),
                Ok(None) if started.elapsed() > self.timeout => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                Ok(None) => {
                    std::thread::sleep(nap);
                    nap = (nap * 2).min(Duration::from_millis(20));
                }
                Err(e) => return Err(format!("extractor: {e}")),
            }
        };
        let out = reader.join().unwrap_or_default();
        let err = err_reader.join().unwrap_or_default();
        let Some(status) = status else {
            return Err(format!("timeout ({} s)", self.timeout.as_secs()));
        };
        if !status.success() {
            let msg = String::from_utf8_lossy(&err).trim().to_owned();
            return Err(match status.code() {
                Some(EXIT_ERROR) if !msg.is_empty() => msg,
                Some(c) => format!("extractor exited with {c}: {msg}"),
                None => format!("extractor killed ({})", signal_name(&status)),
            });
        }
        let (flag, text) = out.split_first().ok_or("extractor: no output")?;
        let mut text = String::from_utf8_lossy(text).into_owned();
        let mut truncated = *flag == b'T';
        if text.len() > self.limits.max_text {
            let mut cut = self.limits.max_text;
            while !text.is_char_boundary(cut) {
                cut -= 1;
            }
            text.truncate(cut);
            truncated = true;
        }
        Ok(Extracted { text, truncated })
    }
}

#[cfg(unix)]
fn signal_name(s: &std::process::ExitStatus) -> String {
    use std::os::unix::process::ExitStatusExt;
    match s.signal() {
        Some(libc::SIGKILL) => "SIGKILL: memory or CPU limit".into(),
        Some(libc::SIGXCPU) => "SIGXCPU: CPU limit".into(),
        Some(libc::SIGSEGV) => "SIGSEGV".into(),
        Some(libc::SIGABRT) => "SIGABRT: out of memory or abort".into(),
        Some(n) => format!("signal {n}"),
        None => "unknown".into(),
    }
}

#[cfg(not(unix))]
fn signal_name(_: &std::process::ExitStatus) -> String {
    "terminated".into()
}

/// Limits applied in the child, between fork and exec.
#[cfg(unix)]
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
        #[cfg(target_os = "linux")]
        {
            libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
            set_io_idle();
        }
    }
}

/// I/O priority "idle" for the calling thread or process (Linux): reads only when the disk is
/// otherwise unused.
#[cfg(target_os = "linux")]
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

/// Entry point of the child: `<format> <path> <max_text> <max_input> <max_unzipped>`. Returns
/// the exit code.
pub fn child_main(args: &[String]) -> i32 {
    let fail = |m: &str| {
        let _ = writeln!(std::io::stderr(), "{m}");
        EXIT_ERROR
    };
    let [format, path, max_text, max_input, max_unzipped] = args else {
        return fail("usage: extract <format> <path> <max_text> <max_input> <max_unzipped>");
    };
    let Some(format) = Format::parse(format) else {
        return fail("unknown format");
    };
    let num = |s: &str| s.parse::<u64>().map_err(|_| format!("bad number {s}"));
    let limits = match (num(max_text), num(max_input), num(max_unzipped)) {
        (Ok(t), Ok(i), Ok(z)) => Limits {
            max_text: t as usize,
            max_input: i,
            max_unzipped: z,
        },
        _ => return fail("bad limits"),
    };
    // A panic must end as an error message, not a backtrace on stderr.
    std::panic::set_hook(Box::new(|info| {
        let _ = writeln!(std::io::stderr(), "extractor panic: {info}");
    }));
    match extract::extract(Path::new(path), format, &limits) {
        Ok(e) => {
            let mut o = std::io::stdout().lock();
            let _ = o.write_all(if e.truncated { b"T" } else { b"C" });
            let _ = o.write_all(e.text.as_bytes());
            let _ = o.flush();
            0
        }
        Err(m) => fail(&m),
    }
}
