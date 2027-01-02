//! The program as the supervisor and the application run it.

use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use twake_core::secrets::{Account, FileStore, SecretStore};
use twake_core::store::Store;
use twake_core::{PERSONAL_FEED, ROOT_DIR_ID};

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

/// An account whose Twake space does not answer.
fn account_file(dir: &Path) -> String {
    let file = dir.join("token.json");
    let account = Account {
        instance: "http://127.0.0.1:9".into(),
        access_token: "x".into(),
        ..Default::default()
    };
    FileStore::new(&file).save(&account).unwrap();
    file.to_string_lossy().into_owned()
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
    let token = account_file(&dir);
    let (mut p, log, line) = service(&dir, &["--token-file", &token]);
    assert!(line.contains("initial sync"), "{line:?}");
    // The supervisor is killed: nobody reads what the service says any more, and its input closes.
    drop(log);
    drop(p.stdin.take());
    assert!(ends(&mut p));
    let _ = std::fs::remove_dir_all(&dir);
}

/// From a file that macOS puts in the folder to the answer of the search: the indexer of the service, and the child that
/// reads the file for it.
#[test]
fn finds_a_file_by_its_text() {
    const PDF: &str = "%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 100]/Contents 4 0 R/Resources<</Font<</F 5 0 R>>>>>>endobj
4 0 obj<</Length 49>>stream
BT /F 12 Tf 10 50 Td (Rapport trimestriel) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
";
    let dir = folder("search");
    let place = dir.join("folder");
    std::fs::create_dir_all(&place).unwrap();
    std::fs::create_dir_all(dir.join("data")).unwrap();
    let mut store = Store::open(&dir.join("data/twake.db")).unwrap();
    let md5 = twake_core::util::md5_base64(PDF.as_bytes());
    let page = json!({"last_seq": "9-z", "pending": 0, "results": [
        {"id": ROOT_DIR_ID, "seq": "1", "doc": {"_id": ROOT_DIR_ID, "_rev": "1-r", "type": "directory", "path": "/"}},
        {"id": "f1", "seq": "1", "doc": {"_id": "f1", "_rev": "1-a", "type": "file", "name": "a.pdf",
            "dir_id": ROOT_DIR_ID, "size": PDF.len().to_string(), "md5sum": md5}}]});
    let page = serde_json::from_value(page).unwrap();
    store.apply_page(PERSONAL_FEED, &page).unwrap();
    let ino = store.node_by_id("f1").unwrap().unwrap().ino;

    let (mut p, _log, _) = service(&dir, &["--token-file", &account_file(&dir)]);
    let ask = |method: &str, p: Value| -> Value {
        let t0 = Instant::now();
        loop {
            match twake_service::rpc::call(&dir.join("s"), method, p.clone(), false) {
                Ok(v) if v["error"].is_null() => break v["result"].clone(),
                Ok(v) => panic!("{method}: {v}"),
                Err(e) if t0.elapsed() > Duration::from_secs(10) => panic!("{method}: {e}"),
                Err(_) => std::thread::sleep(Duration::from_millis(20)), // the service is starting
            }
        }
    };
    ask("fp.folder", json!({"path": place, "enabled": true}));
    // The supervisor has seen a file come: the indexer looks at it, and at nothing else until told again.
    let looks = || {
        let from = twake_core::util::now_s();
        ask("fp.evictable", json!({"items": [ino]}));
        let done = |s: &Value| {
            s["last_round_at"].as_f64() > Some(from) && s["queued"] == 0 && s["current"].is_null()
        };
        let t0 = Instant::now();
        while !done(&ask("search.status", json!({}))) && t0.elapsed() < Duration::from_secs(30) {
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let search = || ask("search.query", json!({"q": "trimestriel"}))["items"].clone();
    looks(); // macOS has not put the file there yet
    std::fs::write(
        place.join("a.pdf"),
        PDF.replace("trimestriel", "du semestre"),
    )
    .unwrap();
    looks(); // another version of it
    std::fs::write(place.join("a.pdf"), PDF).unwrap();
    looks();
    let t0 = Instant::now();
    while search() == json!([]) && t0.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(20)); // the index is being written
    }
    let (found, status) = (search(), ask("search.status", json!({})));
    drop(p.stdin.take());
    assert!(ends(&mut p));
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(found[0]["name"], "a.pdf", "{status}");
    assert_eq!(found[0]["match"], "content");
    assert_eq!(status["sandbox"]["network"], true, "{status}");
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
