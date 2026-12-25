//! The program as the supervisor and the application run it.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use twake_core::secrets::{Account, FileStore, SecretStore};

const PROGRAM: &str = env!("CARGO_BIN_EXE_twake-vfs-macos");

fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("twake-mac-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Runs the service until its first words. When its Twake space does not answer, it keeps trying its first
/// synchronization.
fn service(dir: &Path, account: &[&str]) -> (Child, BufReader<std::process::ChildStderr>, String) {
    let mut p = Command::new(PROGRAM)
        .arg("serve")
        .args(["--data-dir".as_ref(), dir.join("data").as_os_str()])
        .args(["--socket".as_ref(), dir.join("s").as_os_str()])
        .args(account)
        .stdin(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut log = BufReader::new(p.stderr.take().unwrap());
    let mut line = String::new();
    log.read_line(&mut line).unwrap();
    (p, log, line)
}

fn ends(p: &mut Child) -> bool {
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_secs(5) {
        if p.try_wait().unwrap().is_some() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = p.kill();
    let _ = p.wait();
    false
}

#[test]
fn does_not_outlive_the_supervisor() {
    let dir = folder("process");
    let token = dir.join("token.json");
    let account = Account {
        instance: "http://127.0.0.1:9".into(),
        access_token: "x".into(),
        ..Default::default()
    };
    FileStore::new(&token).save(&account).unwrap();
    let (mut p, log, line) = service(&dir, &["--token-file", token.to_str().unwrap()]);
    assert!(line.contains("initial sync"), "{line:?}");
    // The supervisor is killed: nobody reads what the service says any more, and its input closes.
    drop(log);
    drop(p.stdin.take());
    assert!(ends(&mut p));
    let _ = std::fs::remove_dir_all(&dir);
}

/// The application stores the account at the end of its wizard, then the supervisor starts the service. In the login
/// keychain of whoever runs the tests: an item of our own, removed at the end.
#[cfg(target_os = "macos")]
#[test]
fn takes_its_account_from_the_keychain() {
    use std::io::Write;
    // A port nobody listens to.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .unwrap()
        .port();
    let instance = format!("http://127.0.0.1:{port}");
    let account = |args: &[&str], given: &str| -> (i32, serde_json::Value) {
        let mut p = Command::new(PROGRAM)
            .args(["--instance", &instance, "account"])
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = p.stdin.take().unwrap();
        input.write_all(given.as_bytes()).unwrap();
        drop(input);
        let out = p.wait_with_output().unwrap();
        let said = serde_json::from_slice(&out.stdout).unwrap_or_default();
        (out.status.code().unwrap(), said)
    };
    let given =
        serde_json::json!({"instance": instance, "access_token": "t", "refresh_token": "r"});
    let before = account(&["show"], "");
    let saved = account(&["save"], &given.to_string());
    let public = account(&["show"], "");
    let all = account(&["show", "--secrets"], "");
    let dir = folder("keychain");
    let (mut p, _log, line) = service(&dir, &["--instance", &instance]);
    drop(p.stdin.take());
    let ended = ends(&mut p);
    let deleted = account(&["delete"], "");
    let (_, _, orphan) = service(&dir, &["--instance", &instance]);
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(before.0, 3);
    assert_eq!((saved.0, &saved.1["store"]), (0, &"keychain".into()));
    assert_eq!((public.0, &public.1["instance"]), (0, &given["instance"]));
    assert!(!public.1.to_string().contains("token"), "{}", public.1);
    assert_eq!((all.0, &all.1["refresh_token"]), (0, &"r".into()));
    assert!(line.contains("initial sync"), "{line:?}");
    assert!(ended);
    assert_eq!(deleted.1["deleted"], true);
    assert!(orphan.contains("no account (keychain)"), "{orphan:?}");
}
