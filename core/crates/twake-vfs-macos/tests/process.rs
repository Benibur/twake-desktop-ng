//! The service as the supervisor runs it.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use twake_core::secrets::{Account, FileStore, SecretStore};

/// A service whose Twake space does not answer: it keeps trying its first synchronization.
fn service(dir: &std::path::Path) -> Child {
    std::fs::create_dir_all(dir).unwrap();
    let token = dir.join("token.json");
    let account = Account {
        instance: "http://127.0.0.1:9".into(),
        access_token: "x".into(),
        ..Default::default()
    };
    FileStore::new(&token).save(&account).unwrap();
    Command::new(env!("CARGO_BIN_EXE_twake-vfs-macos"))
        .arg("serve")
        .args(["--data-dir".as_ref(), dir.join("data").as_os_str()])
        .args(["--socket".as_ref(), dir.join("s").as_os_str()])
        .args(["--token-file".as_ref(), token.as_os_str()])
        .stdin(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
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
    let dir = std::env::temp_dir().join(format!("twake-mac-process-{}", std::process::id()));
    let mut p = service(&dir);
    let mut log = BufReader::new(p.stderr.take().unwrap());
    let mut line = String::new();
    log.read_line(&mut line).unwrap();
    assert!(line.contains("initial sync"), "{line:?}");
    // The supervisor is killed: nobody reads what the service says any more, and its input closes.
    drop(log);
    drop(p.stdin.take());
    assert!(ends(&mut p));
    let _ = std::fs::remove_dir_all(&dir);
}
