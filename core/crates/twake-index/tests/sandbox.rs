//! The extraction child cannot reach the network nor read the user's files (S2, Q4 of
//! `points/index-plein-texte.md`). This test binary starts itself as the confined child (the
//! test `probe_child`, selected by its name, with the marker `TDESK-PROBE`), which tries
//! everything and reports each attempt on its stdout; the parent checks the report.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::time::Duration;
use twake_index::sandbox::{self, Ended, Sandbox};

const MARK: &str = "TDESK-PROBE";

fn report(name: &str, r: Result<String, String>) {
    let line = match r {
        Ok(d) => format!("\nPROBE {name} open {d}\n"),
        Err(e) => format!("\nPROBE {name} blocked {e}\n"),
    };
    // Straight to the descriptor: the test harness captures `println!`.
    let _ = std::io::stdout().write_all(line.as_bytes());
}

fn tcp(addr: &str) -> Result<String, String> {
    let a: SocketAddr = addr.parse().unwrap();
    TcpStream::connect_timeout(&a, Duration::from_secs(3))
        .map(|_| "connected".to_owned())
        .map_err(|e| e.to_string())
}

/// A DNS question (A record of example.com) to `server`, and its answer within 3 s: a packet
/// that went out and came back (on Windows, a UDP send from a container "succeeds" even when
/// the packet is dropped).
fn dns_query(server: &str) -> Result<String, String> {
    let s = UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| e.to_string())?;
    let mut q = vec![0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0];
    for label in ["example", "com"] {
        q.push(label.len() as u8);
        q.extend(label.bytes());
    }
    q.extend([0, 0, 1, 0, 1]);
    s.send_to(&q, server).map_err(|e| e.to_string())?;
    let mut buf = [0u8; 512];
    s.recv_from(&mut buf)
        .map(|(n, _)| format!("answer of {n} bytes"))
        .map_err(|e| e.to_string())
}

/// Reaches the service of macOS that downloads for the others: the network without a socket.
#[cfg(target_os = "macos")]
fn system_service() -> Result<String, String> {
    unsafe extern "C" {
        static bootstrap_port: libc::mach_port_t;
        fn bootstrap_look_up(
            from: libc::mach_port_t,
            name: *const libc::c_char,
            port: *mut libc::mach_port_t,
        ) -> libc::c_int;
    }
    let mut port = 0;
    // SAFETY: a valid C string, and a port to fill in.
    match unsafe {
        bootstrap_look_up(
            bootstrap_port,
            c"com.apple.nsurlsessiond".as_ptr(),
            &mut port,
        )
    } {
        0 => Ok("reached".into()),
        e => Err(format!("bootstrap error {e}")),
    }
}

/// Reads what macOS tells of the process `pid` to those of the same user.
#[cfg(target_os = "macos")]
fn read_process(pid: libc::c_int) -> Result<String, String> {
    let mut path = [0u8; 4096];
    // SAFETY: a buffer, and its size.
    match unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) } {
        n if n > 0 => Ok(format!("{n} bytes")),
        _ => Err(std::io::Error::last_os_error().to_string()),
    }
}

#[cfg(target_os = "macos")]
fn start_process() -> Result<String, String> {
    std::process::Command::new("/usr/bin/true")
        .status()
        .map(|s| s.to_string())
        .map_err(|e| e.to_string())
}

/// The child side (does nothing in a normal run).
#[test]
fn probe_child() {
    let args: Vec<String> = std::env::args().collect();
    let Some(at) = args.iter().position(|a| a == MARK) else {
        return;
    };
    let arg = |k: &str| {
        args[at..]
            .iter()
            .find_map(|a| a.strip_prefix(&format!("{k}=")).map(str::to_owned))
            .unwrap()
    };
    report("confine", sandbox::confine_self().map(|_| String::new()));
    match args[at..].iter().find_map(|a| a.strip_prefix("mode=")) {
        Some("hang") => std::thread::sleep(Duration::from_secs(120)),
        Some("alloc") => {
            let mut v: Vec<Vec<u8>> = Vec::new();
            for _ in 0..64 {
                v.push(vec![1u8; 64 << 20]); // 4 GiB in all, touched
            }
            report("alloc", Ok(format!("{}", v.len())));
            std::process::exit(0);
        }
        _ => {}
    }
    let mut input = String::new();
    report(
        "stdin",
        std::io::stdin()
            .read_to_string(&mut input)
            .map(|_| input.clone())
            .map_err(|e| e.to_string()),
    );
    report("tcp-local", tcp(&arg("local")));
    let internet = arg("internet");
    if !internet.is_empty() {
        report("tcp-internet", tcp(&internet));
    }
    let dns = arg("dns");
    if !dns.is_empty() {
        report("udp-dns", dns_query(&dns));
    }
    report(
        "udp-bind",
        UdpSocket::bind("0.0.0.0:0")
            .map(|_| "bound".to_owned())
            .map_err(|e| e.to_string()),
    );
    report(
        "file",
        std::fs::read_to_string(arg("secret")).map_err(|e| e.to_string()),
    );
    #[cfg(unix)]
    {
        report(
            "unix",
            std::os::unix::net::UnixStream::connect(arg("unix"))
                .map(|_| "connected".to_owned())
                .map_err(|e| e.to_string()),
        );
    }
    #[cfg(target_os = "macos")]
    {
        report("service", system_service());
        report("read-parent", read_process(arg("ppid").parse().unwrap()));
        report("exec", start_process());
        // SAFETY: signal 0 only asks whether the process may be signalled.
        let r = unsafe { libc::kill(arg("ppid").parse().unwrap(), 0) };
        report(
            "signal",
            match r {
                0 => Ok("allowed".into()),
                _ => Err(std::io::Error::last_os_error().to_string()),
            },
        );
        let left: Vec<String> = (3..256)
            // SAFETY: plain system call, on descriptors that are mostly not open.
            .filter(|&fd| unsafe { libc::fcntl(fd, libc::F_GETFD) } >= 0)
            .map(|fd| fd.to_string())
            .collect();
        report(
            "inherited",
            match left.is_empty() {
                true => Err("none".into()),
                false => Ok(left.join(" ")),
            },
        );
    }
    #[cfg(target_os = "linux")]
    {
        let ppid = arg("ppid");
        report(
            "proc-mem",
            std::fs::File::open(format!("/proc/{ppid}/mem"))
                .map(|_| "opened".to_owned())
                .map_err(|e| e.to_string()),
        );
        let pid: libc::pid_t = ppid.parse().unwrap();
        // SAFETY: plain syscalls; a successful attach is detached at once.
        let r = unsafe { libc::ptrace(libc::PTRACE_ATTACH, pid, 0, 0) };
        report(
            "ptrace",
            if r == 0 {
                unsafe { libc::ptrace(libc::PTRACE_DETACH, pid, 0, 0) };
                Ok("attached".into())
            } else {
                Err(std::io::Error::last_os_error().to_string())
            },
        );
        let mut params = [0u8; 120]; // struct io_uring_params
        let r = unsafe { libc::syscall(libc::SYS_io_uring_setup, 4, params.as_mut_ptr()) };
        report(
            "io_uring",
            if r >= 0 {
                Ok("ring".into())
            } else {
                Err(std::io::Error::last_os_error().to_string())
            },
        );
        report(
            "exec",
            std::process::Command::new("/bin/true")
                .status()
                .map(|s| s.to_string())
                .map_err(|e| e.to_string()),
        );
    }
    let _ = std::io::stdout().flush();
    std::process::exit(0);
}

/// Some DNS server answering from this machine (control), if any.
fn dns() -> Option<&'static str> {
    ["1.1.1.1:53", "9.9.9.9:53"]
        .into_iter()
        .find(|a| dns_query(a).is_ok())
}

/// Some host of the Internet reachable from this machine (control), if any.
fn internet() -> Option<&'static str> {
    ["1.1.1.1:443", "9.9.9.9:443"]
        .into_iter()
        .find(|a| tcp(a).is_ok())
}

#[test]
fn the_extraction_child_has_no_network_and_no_files() {
    let dir = std::env::temp_dir().join(format!("tdesk-probe-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let secret = dir.join("secret.txt");
    std::fs::write(&secret, "secret").unwrap();
    let input = dir.join("input.txt");
    std::fs::write(&input, "probe-input").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let local = listener.local_addr().unwrap().to_string();
    #[cfg(unix)]
    let unix_path = dir.join("s.sock");
    #[cfg(unix)]
    let _unix = std::os::unix::net::UnixListener::bind(&unix_path).unwrap();
    // A connection not marked yet as this process's own: the child inherits it (`inherited`).
    #[cfg(target_os = "macos")]
    // SAFETY: a copy of an open descriptor, closed with the process.
    assert!(unsafe { libc::dup(std::os::fd::AsRawFd::as_raw_fd(&listener)) } > 2);
    let internet = internet().unwrap_or("");
    let dns = dns().unwrap_or("");

    let mut sb = Sandbox::current_exe().unwrap();
    sb.args = vec![];
    sb.timeout = Duration::from_secs(30);
    let mut extra: Vec<String> = ["probe_child", "--exact", "--nocapture", "--test-threads=1"]
        .map(String::from)
        .to_vec();
    extra.extend([
        "--".into(),
        MARK.into(),
        format!("local={local}"),
        format!("internet={internet}"),
        format!("dns={dns}"),
        format!("secret={}", secret.display()),
        format!("ppid={}", std::process::id()),
    ]);
    #[cfg(unix)]
    extra.push(format!("unix={}", unix_path.display()));
    let run = sb
        .run(&extra, std::fs::File::open(&input).unwrap(), 1 << 20)
        .unwrap();
    let out = String::from_utf8_lossy(&run.stdout);
    let err = String::from_utf8_lossy(&run.stderr);
    eprintln!("{out}\n{err}");
    assert_eq!(run.ended, Ended::Exited(0), "{out}\n{err}");
    let probe = |name: &str| -> String {
        out.lines()
            .find_map(|l| l.strip_prefix(&format!("PROBE {name} ")))
            .unwrap_or_else(|| panic!("no probe {name}:\n{out}\n{err}"))
            .to_owned()
    };
    let blocked = |name: &str| {
        let r = probe(name);
        assert!(r.starts_with("blocked"), "{name} not blocked: {r}");
    };
    assert!(probe("confine").starts_with("open"));
    assert_eq!(probe("stdin"), "open probe-input");
    blocked("tcp-local");
    if !internet.is_empty() {
        blocked("tcp-internet");
    } else {
        eprintln!("no Internet from this machine: the Internet probe is skipped");
    }
    if !dns.is_empty() {
        blocked("udp-dns");
    } else {
        eprintln!("no DNS answer from this machine: the UDP probe is skipped");
    }
    #[cfg(unix)]
    blocked("udp-bind"); // a Windows container may bind a socket, not use it
    let conf = sandbox::confinement();
    assert!(conf.network, "{conf:?}");
    if conf.filesystem {
        blocked("file");
    }
    #[cfg(unix)]
    blocked("unix");
    #[cfg(target_os = "macos")]
    {
        // Controls: this process, not confined, can.
        assert_eq!(system_service(), Ok("reached".into()));
        assert!(read_process(std::os::unix::process::parent_id() as i32).is_ok());
        assert!(start_process().is_ok());
        for name in ["service", "read-parent", "exec", "signal", "inherited"] {
            blocked(name);
        }
    }
    #[cfg(target_os = "linux")]
    {
        blocked("ptrace");
        blocked("io_uring");
        blocked("exec"); // no new process (seccomp), whatever Landlock
        if conf.filesystem {
            blocked("proc-mem");
        }
    }
    // Nothing reached the listener.
    assert!(listener.accept().is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

/// The probe child with `mode=<mode>`.
fn probe_run(mode: &str, timeout: Duration) -> twake_index::sandbox::Run {
    let mut sb = Sandbox::current_exe().unwrap();
    sb.args = vec![];
    sb.timeout = timeout;
    let extra: Vec<String> = [
        "probe_child",
        "--exact",
        "--nocapture",
        "--test-threads=1",
        "--",
        MARK,
        &format!("mode={mode}"),
    ]
    .map(String::from)
    .to_vec();
    let f = std::env::current_exe().unwrap(); // any regular file as input
    sb.run(&extra, std::fs::File::open(f).unwrap(), 1 << 20)
        .unwrap()
}

#[test]
fn the_child_is_killed_at_its_limits() {
    let t = std::time::Instant::now();
    let r = probe_run("hang", Duration::from_secs(2));
    assert_eq!(r.ended, Ended::TimedOut);
    assert!(t.elapsed() < Duration::from_secs(10), "{:?}", t.elapsed());
    // 1 GiB of memory at most: allocating 4 GiB ends the child.
    let r = probe_run("alloc", Duration::from_secs(60));
    let out = String::from_utf8_lossy(&r.stdout);
    assert!(!out.contains("PROBE alloc open"), "{out}");
    assert_ne!(r.ended, Ended::Exited(0), "{out}");
    eprintln!("alloc: {:?}", r.ended);
}

#[test]
fn a_named_pipe_or_a_missing_file_is_not_handed_to_the_child() {
    let sb = Sandbox::current_exe().unwrap();
    let dir = std::env::temp_dir().join(format!("tdesk-probe-in-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let e = sb
        .extract(&dir.join("absent.pdf"), twake_index::extract::Format::Pdf)
        .unwrap_err();
    assert!(
        matches!(&e, sandbox::ExtractError::File(m) if m.contains("open")),
        "{e:?}"
    );
    let e = sb
        .extract(&dir, twake_index::extract::Format::Pdf)
        .unwrap_err();
    assert!(matches!(&e, sandbox::ExtractError::File(_)), "{e:?}");
    #[cfg(unix)]
    {
        let fifo = dir.join("fifo.pdf");
        let c = std::ffi::CString::new(fifo.to_string_lossy().as_bytes()).unwrap();
        // SAFETY: valid NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let e = sb
            .extract(&fifo, twake_index::extract::Format::Pdf)
            .unwrap_err();
        assert_eq!(e, sandbox::ExtractError::File("not a regular file".into()));
    }
    let _ = std::fs::remove_dir_all(&dir);
}
