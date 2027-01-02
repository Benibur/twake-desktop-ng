//! Waiting for the extraction child, on Linux and macOS.

use super::{Ended, Run, Sandbox, read_capped};
use std::os::unix::process::ExitStatusExt;
use std::process::Child;
use std::time::{Duration, Instant};

/// Waits for `child`, whose two outputs are pipes. It is killed after [`Sandbox::timeout`], or
/// as soon as `too_big` says so of its process id.
pub fn wait(
    mut child: Child,
    sb: &Sandbox,
    stdout_cap: u64,
    too_big: impl Fn(u32) -> bool,
) -> Result<Run, String> {
    let out = read_capped(child.stdout.take().expect("piped"), stdout_cap);
    let err = read_capped(child.stderr.take().expect("piped"), 4096);
    let started = Instant::now();
    // Most children end within a few milliseconds: poll often at first, then less.
    let mut nap = Duration::from_micros(200);
    let ended = loop {
        let ended = match child.try_wait() {
            Ok(Some(s)) => {
                break match (s.code(), s.signal()) {
                    (Some(c), _) => Ended::Exited(c),
                    (None, sig) => Ended::Killed(signal_name(sig)),
                };
            }
            Ok(None) if started.elapsed() > sb.timeout => Ok(Ended::TimedOut),
            Ok(None) if too_big(child.id()) => Ok(Ended::Killed("memory limit".into())),
            Ok(None) => {
                std::thread::sleep(nap);
                nap = (nap * 2).min(Duration::from_millis(20));
                continue;
            }
            Err(e) => Err(format!("extractor: {e}")),
        };
        let _ = child.kill();
        let _ = child.wait();
        break ended?;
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
