//! Extraction in a confined child process (S2): the service's own binary, run with a hidden
//! subcommand (`twake-sync extract <format> …`), so that a malformed file that makes a parser
//! loop, eat memory, crash or even run code of its author only costs that child, which can
//! neither reach the network nor read the user's files.
//!
//! The service opens the file itself and hands it to the child as its **standard input**: the
//! child never opens a file. Its output (one byte, `C` complete or `T` truncated, then the
//! UTF-8 text) is read on its stdout, up to the text limit only; on an error it writes the
//! message on stderr and exits 3 (4: its confinement could not be set up).
//!
//! Confinement, per system (summary in [`confinement`], shown by `search.status`):
//! - **Linux** ([`linux`]): resource limits (address space, CPU time, no file written, few
//!   descriptors, no core, lowest CPU and I/O priority, killed with the service), then a
//!   seccomp filter installed by the service before `exec`: no socket at all (`socket`,
//!   `socketpair`, `connect`, `bind`, `send*`…), no `io_uring` (which would bypass the
//!   filter), no `ptrace` / `process_vm_*` / `pidfd_getfd` (which would let it drive the
//!   service, which has the network). Then the child confines itself with Landlock, with no
//!   rule: no file can be opened at all (this also closes `/proc/<service>/mem`), and TCP is
//!   refused by the kernel too (Landlock ABI 4+). Without Landlock (old or configured-out
//!   kernel) the seccomp filter still cuts the network; a failure to install the filter means
//!   no extraction.
//! - **Windows** ([`windows`]): the child runs in an AppContainer with no capability (no
//!   network, no access to the user's files) and in a job object (memory, CPU time, a single
//!   process, killed with the service, no UI).
//! - **macOS** ([`macos`]): the child limits itself (CPU time, no file written, few
//!   descriptors, no core, lowest CPU priority), then confines itself with the sandbox of the
//!   system, everything refused: no file can be opened, nothing connected or sent, no process
//!   started nor signalled, no service of the system asked. Its memory is watched by the
//!   service, which kills it over the limit.
//! - Other systems: no isolation, so no extraction of untrusted formats (plain text is still
//!   indexed by the service itself).
//!
//! Plain text (`Format::Text`) is not sent here: it is only decoded, with a bounded read, in
//! the indexer itself (a process per small text file would cost more than the reading).

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "linux")]
pub use linux::set_io_idle;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "macos")]
pub use macos::set_io_idle;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix;
#[cfg(windows)]
pub mod windows;

use crate::extract::{self, Extracted, Format, Limits};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Exit code of the child on an extraction error.
const EXIT_ERROR: i32 = 3;
/// Exit code of the child when its own confinement failed.
const EXIT_SANDBOX: i32 = 4;

/// Why an extraction did not give a text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExtractError {
    /// The file: unreadable, too big, or the child failed on it (crash, limit, parse error).
    /// Set aside until its content changes.
    File(String),
    /// The confined child could not be started: nothing is known about the file, retry later.
    Sandbox(String),
}

impl std::fmt::Display for ExtractError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ExtractError::File(m) => f.write_str(m),
            ExtractError::Sandbox(m) => write!(f, "sandbox: {m}"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct Sandbox {
    /// Program and leading arguments of the child (`[current_exe, "extract"]`).
    pub program: PathBuf,
    pub args: Vec<String>,
    pub timeout: Duration,
    pub max_memory: u64,
    pub limits: Limits,
}

/// How a confined child ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ended {
    Exited(i32),
    /// Killed by a signal or a fatal exception (description).
    Killed(String),
    TimedOut,
}

/// Result of [`Sandbox::run`].
#[derive(Debug)]
pub struct Run {
    pub ended: Ended,
    /// At most `stdout_cap` bytes of its standard output.
    pub stdout: Vec<u8>,
    /// At most 4 KiB of its error output.
    pub stderr: Vec<u8>,
}

/// What confines the extraction child on this system (for `search.status`).
#[derive(Debug, Clone, serde::Serialize)]
pub struct Confinement {
    /// The child cannot use the network.
    pub network: bool,
    /// The child cannot open files (other than what the service hands it).
    pub filesystem: bool,
    /// Mechanisms, e.g. `["rlimits", "seccomp", "landlock-6"]`.
    pub mechanisms: Vec<String>,
}

/// What confines the extraction child on this system.
pub fn confinement() -> Confinement {
    #[cfg(target_os = "linux")]
    {
        let abi = linux::landlock_abi();
        let mut mechanisms = vec!["rlimits".to_owned(), "seccomp".to_owned()];
        if let Some(v) = abi {
            mechanisms.push(format!("landlock-{v}"));
        }
        Confinement {
            network: true,
            filesystem: abi.is_some(),
            mechanisms,
        }
    }
    #[cfg(windows)]
    {
        Confinement {
            network: true,
            filesystem: true,
            mechanisms: vec!["appcontainer".into(), "job".into()],
        }
    }
    #[cfg(target_os = "macos")]
    {
        Confinement {
            network: true,
            filesystem: true,
            mechanisms: vec!["rlimits".into(), "seatbelt".into()],
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        Confinement {
            network: false,
            filesystem: false,
            mechanisms: vec![],
        }
    }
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

    /// Extracts the text of `path` in a confined child process.
    pub fn extract(&self, path: &Path, format: Format) -> Result<Extracted, ExtractError> {
        let input = open_input(path, self.limits.max_input).map_err(ExtractError::File)?;
        let args = [
            format.name().to_owned(),
            self.limits.max_text.to_string(),
            self.limits.max_input.to_string(),
            self.limits.max_unzipped.to_string(),
        ];
        let run = self
            .run(&args, input, self.limits.max_text as u64 + 16)
            .map_err(ExtractError::Sandbox)?;
        let msg = String::from_utf8_lossy(&run.stderr).trim().to_owned();
        match run.ended {
            Ended::Exited(0) => {}
            Ended::TimedOut => {
                return Err(ExtractError::File(format!(
                    "timeout ({} s)",
                    self.timeout.as_secs()
                )));
            }
            Ended::Killed(how) => {
                return Err(ExtractError::File(format!("extractor killed ({how})")));
            }
            Ended::Exited(EXIT_ERROR) if !msg.is_empty() => return Err(ExtractError::File(msg)),
            Ended::Exited(EXIT_SANDBOX) => return Err(ExtractError::Sandbox(msg)),
            Ended::Exited(c) => {
                return Err(ExtractError::File(format!(
                    "extractor exited with {c}: {msg}"
                )));
            }
        }
        let (flag, text) = run
            .stdout
            .split_first()
            .ok_or_else(|| ExtractError::File("extractor: no output".into()))?;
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

    /// Runs `program args… extra…` confined, with `input` as its standard input, and waits for
    /// it (at most [`Sandbox::timeout`], then it is killed). `Err`: it could not be started.
    pub fn run(&self, extra: &[String], input: File, stdout_cap: u64) -> Result<Run, String> {
        #[cfg(target_os = "linux")]
        return linux::run(self, extra, input, stdout_cap);
        #[cfg(target_os = "macos")]
        return macos::run(self, extra, input, stdout_cap);
        #[cfg(windows)]
        return windows::run(self, extra, input, stdout_cap);
        #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
        {
            let _ = (extra, input, stdout_cap);
            Err("no network isolation for the extractor on this system".into())
        }
    }
}

/// Opens the file handed to the child: a regular file of at most `max` bytes. Never blocks
/// (a named pipe is refused, not read), never downloads a placeholder (Windows, macOS).
fn open_input(path: &Path, max: u64) -> Result<File, String> {
    let f = crate::extract::open_read(path).map_err(|e| format!("open: {e}"))?;
    let meta = f.metadata().map_err(|e| format!("stat: {e}"))?;
    if !meta.is_file() {
        return Err("not a regular file".into());
    }
    if meta.len() > max {
        return Err(format!("larger than {max} bytes"));
    }
    Ok(f)
}

/// Reads at most `cap` bytes of `r` in a thread, then drains the rest (a child writing more
/// than announced must not block on the pipe).
fn read_capped<R: Read + Send + 'static>(mut r: R, cap: u64) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = (&mut r).take(cap).read_to_end(&mut buf);
        let _ = std::io::copy(&mut r, &mut std::io::sink());
        buf
    })
}

/// Confinement the child applies to itself, before reading anything (Linux: Landlock; macOS:
/// all of it). Also called by the probes of the tests.
pub fn confine_self() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    linux::restrict_self()?;
    #[cfg(target_os = "macos")]
    macos::restrict_self()?;
    Ok(())
}

/// Entry point of the child: `<format> <max_text> <max_input> <max_unzipped>`, the content on
/// its standard input. Returns the exit code.
pub fn child_main(args: &[String]) -> i32 {
    let fail = |code: i32, m: &str| {
        let _ = writeln!(std::io::stderr(), "{m}");
        code
    };
    // A panic must end as an error message, not a backtrace on stderr.
    std::panic::set_hook(Box::new(|info| {
        let _ = writeln!(std::io::stderr(), "extractor panic: {info}");
    }));
    if let Err(e) = confine_self() {
        return fail(EXIT_SANDBOX, &e);
    }
    let [format, max_text, max_input, max_unzipped] = args else {
        return fail(
            EXIT_ERROR,
            "usage: extract <format> <max_text> <max_input> <max_unzipped> < content",
        );
    };
    let Some(format) = Format::parse(format) else {
        return fail(EXIT_ERROR, "unknown format");
    };
    let num = |s: &str| s.parse::<u64>().map_err(|_| format!("bad number {s}"));
    let limits = match (num(max_text), num(max_input), num(max_unzipped)) {
        (Ok(t), Ok(i), Ok(z)) => Limits {
            max_text: t as usize,
            max_input: i,
            max_unzipped: z,
        },
        _ => return fail(EXIT_ERROR, "bad limits"),
    };
    let mut bytes = Vec::new();
    if let Err(e) = std::io::stdin()
        .lock()
        .take(limits.max_input + 1)
        .read_to_end(&mut bytes)
    {
        return fail(EXIT_ERROR, &format!("read: {e}"));
    }
    match extract::extract_bytes(&bytes, format, &limits) {
        Ok(e) => {
            let mut o = std::io::stdout().lock();
            let _ = o.write_all(if e.truncated { b"T" } else { b"C" });
            let _ = o.write_all(e.text.as_bytes());
            let _ = o.flush();
            0
        }
        Err(m) => fail(EXIT_ERROR, &m),
    }
}
