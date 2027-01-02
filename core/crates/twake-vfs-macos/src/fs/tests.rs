//! The methods as the extension calls them, on a real store, without a server.

use super::*;
use crate::contents::FolderContents;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::net::{TcpListener, TcpStream};
use std::os::unix::net::UnixStream;
use twake_core::api::{Client, Credentials};
use twake_core::cache::ContentCache;
use twake_core::model::ChangesPage;
use twake_core::replicated_fs::content_version;
use twake_core::store::Share;
use twake_core::{PERSONAL_FEED, SHARED_DRIVES_DIR_ID, drive_feed};
use twake_index::indexer::Contents;
use twake_service::rpc;

struct Mac {
    dir: PathBuf,
    store: Store,
    shared: Arc<Shared>,
    fs: Arc<MacFs>,
}

/// [`rpc::serve`] changes the umask of the whole process for a moment: a folder another test makes then cannot be used.
static UMASK: Mutex<()> = Mutex::new(());

impl Drop for Mac {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn dir_doc(id: &str, rev: &str, parent: &str, name: &str, trashed: bool) -> Value {
    json!({"id": id, "seq": "1", "doc": {"_id": id, "_rev": rev, "type": "directory", "name": name,
        "dir_id": parent, "path": format!("/{name}"), "trashed": trashed, "updated_at": "2026-12-24T19:10:49Z"}})
}

fn file_doc(id: &str, rev: &str, parent: &str, name: &str, text: &str, trashed: bool) -> Value {
    json!({"id": id, "seq": "1", "doc": {"_id": id, "_rev": rev, "type": "file", "name": name,
        "dir_id": parent, "size": text.len().to_string(), "trashed": trashed,
        "md5sum": twake_core::util::md5_base64(text.as_bytes())}})
}

impl Mac {
    /// /Docs (d1) with a.txt (f1, « one »), the trash, and two shared drives: Équipe (r1, writable) and Lecture
    /// (r2, read-only) with r.txt (g2).
    fn new() -> Self {
        Self::with(None)
    }

    fn with(client: Option<Arc<Client>>) -> Self {
        static N: AtomicU64 = AtomicU64::new(0);
        let _alone = UMASK.lock();
        let dir = std::env::temp_dir().join(format!(
            "twake-mac-test-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let pending = dir.join("pending");
        std::fs::create_dir_all(&pending).unwrap();
        let db = dir.join("twake.db");
        let mut store = Store::open(&db).unwrap();
        feed(
            &mut store,
            &[
                dir_doc(ROOT_DIR_ID, "1-r", "", "", false),
                dir_doc(TRASH_DIR_ID, "1-t", ROOT_DIR_ID, ".cozy_trash", false),
                dir_doc("d1", "1-d", ROOT_DIR_ID, "Docs", false),
                file_doc("f1", "1-a", "d1", "a.txt", "one", false),
            ],
        );
        store.ensure_shared_drives_dir().unwrap();
        for (sid, root, name, read_only) in
            [("s1", "r1", "Équipe", false), ("s2", "r2", "Lecture", true)]
        {
            store
                .upsert_share(&Share {
                    sharing_id: sid.into(),
                    kind: "drive".into(),
                    root_id: root.into(),
                    name: name.into(),
                    read_only,
                    owner: None,
                    instance: None,
                })
                .unwrap();
            store.ensure_drive_root(sid, root, name).unwrap();
        }
        let docs = [file_doc("g2", "1-g", "r2", "r.txt", "read", false)];
        apply(&mut store, &drive_feed("s2"), &docs);
        let own = Store::open(&db).unwrap();
        let mut fs = MacFs::new(own, pending.clone(), dir.join("exchange")).unwrap();
        fs.opener.program = "/bin/cat".into();
        let fs = Arc::new(fs);
        let shared = Arc::new(Shared::new(
            db,
            pending,
            Arc::new(ContentCache::new(&dir.join("cache")).unwrap()),
            client,
            fs.clone(),
        ));
        Mac {
            dir,
            store,
            shared,
            fs,
        }
    }

    fn call(&mut self, method: &str, p: Value) -> Answer {
        self.fs
            .call(&mut self.store, &self.shared, method, &p, &mut |_| true)
    }

    fn ok(&mut self, method: &str, p: Value) -> Value {
        match self.call(method, p) {
            Ok(v) => v,
            Err(e) => panic!("{method}: {} {}", e.code, e.message),
        }
    }

    fn code(&mut self, method: &str, p: Value) -> i64 {
        match self.call(method, p) {
            Ok(v) => panic!("{method}: {v}"),
            Err(e) => e.code,
        }
    }

    /// A content as the extension hands it over.
    fn gives(&self, text: &str) -> String {
        let p = self
            .dir
            .join("exchange")
            .join(format!("in-{}", self.fs.serial()));
        std::fs::write(&p, text).unwrap();
        p.to_string_lossy().into_owned()
    }

    /// A call of the application, through the socket.
    fn api(&self, method: &str, p: Value) -> Value {
        let socket = self.dir.join("s");
        if !socket.exists() {
            let _alone = UMASK.lock();
            rpc::serve(&socket, self.shared.clone()).unwrap();
        }
        let answer = rpc::call(&socket, method, p, false).unwrap();
        assert!(answer["error"].is_null(), "{method}: {answer}");
        answer["result"].clone()
    }

    /// The state of the service, each time the application is told about it.
    fn states(&self) -> impl Iterator<Item = Value> + use<> {
        self.api("status", json!({})); // the socket is there
        let mut events = UnixStream::connect(self.dir.join("s")).unwrap();
        events
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        writeln!(events, r#"{{"id": 1, "method": "subscribe"}}"#).unwrap();
        BufReader::new(events)
            .lines()
            .map(|l| serde_json::from_str::<Value>(&l.unwrap()).unwrap())
            .map(|v| v["params"]["status"].clone())
            .filter(|s| !s.is_null())
    }

    fn ino(&self, id: &str) -> u64 {
        self.store.node_by_id(id).unwrap().unwrap().ino
    }

    /// Changes of the server, then the end of an engine cycle.
    fn server(&mut self, docs: &[Value]) {
        feed(&mut self.store, docs);
        self.end_of_cycle();
    }

    fn end_of_cycle(&mut self) {
        self.store.plan("Alice").unwrap();
        self.fs.changed(&self.store, &[]);
    }

    /// The same for a shared drive: its deletions are applied once every feed was read.
    fn drive(&mut self, feed: &str, docs: &[Value]) {
        apply(&mut self.store, feed, docs);
        self.store
            .apply_deferred_deletes(&Default::default())
            .unwrap();
        self.end_of_cycle();
    }

    /// Everything queued for `ino` was sent.
    fn sent(&self, ino: u64) {
        for op in self.store.ops_of(ino).unwrap() {
            self.store.op_done(op.id).unwrap();
        }
    }

    fn names(&mut self, place: Value) -> Vec<String> {
        let v = self.ok("fp.children", json!({"id": place}));
        let mut names: Vec<String> = v["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["name"].as_str().unwrap().to_owned())
            .collect();
        names.sort();
        names
    }

    fn queue(&self) -> Vec<String> {
        let ops = self.store.ops(true).unwrap();
        ops.iter().map(|o| o.kind.clone()).collect()
    }

    fn pending_files(&self) -> usize {
        std::fs::read_dir(self.dir.join("pending")).unwrap().count()
    }

    fn exchange_files(&self) -> usize {
        std::fs::read_dir(self.dir.join("exchange"))
            .unwrap()
            .count()
    }

    fn fetched(&mut self, ino: u64) -> String {
        let v = self.ok("fp.fetch", json!({"id": ino}));
        let path = v["path"].as_str().unwrap();
        let text = std::fs::read_to_string(path).unwrap();
        std::fs::remove_file(path).unwrap();
        text
    }

    /// What the system asks for a rename over the file `ino`, whose content it holds is `text`, before anything else.
    fn gives_way(&mut self, ino: u64, text: &str) {
        self.ok("fp.delete", json!({"id": ino, "base": version(text)}));
    }

    /// The system creates a file: its number.
    fn creates(&mut self, parent: u64, name: &str, text: &str) -> u64 {
        let p = json!({"parent": parent, "name": name, "path": self.gives(text)});
        let item = self.ok("fp.create", p)["item"].clone();
        assert_eq!(item["name"], name);
        item["id"].as_u64().unwrap()
    }

    /// The system calls `ino`, whose content it holds is `text`, `name` in `parent`.
    fn renames(&mut self, ino: u64, text: &str, parent: u64, name: &str) {
        let p = json!({"id": ino, "fields": ["parent", "name"], "parent": parent, "name": name, "base": version(text)});
        let done = self.ok("fp.modify", p);
        let item = &done["item"];
        assert_eq!((&item["id"], &item["name"]), (&json!(ino), &json!(name)));
        assert_eq!(done["fetch"], false);
    }
}

fn version(text: &str) -> String {
    twake_core::util::md5_base64(text.as_bytes())
}

/// The document of a change, as the server answers a request.
fn doc(change: &Value) -> twake_core::model::FileDoc {
    serde_json::from_value(change["doc"].clone()).unwrap()
}

fn feed(store: &mut Store, docs: &[Value]) {
    apply(store, PERSONAL_FEED, docs);
}

fn apply(store: &mut Store, feed: &str, docs: &[Value]) {
    let page = json!({"last_seq": "9-z", "pending": 0, "results": docs}).to_string();
    let page: ChangesPage = serde_json::from_str(&page).unwrap();
    store.apply_page(feed, &page).unwrap();
}

#[test]
fn lists_folders_and_tells_changes() {
    let mut m = Mac::new();
    assert_eq!(m.names(json!(1)), ["Docs", "Drives partagés"]);
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let a = &m.ok("fp.children", json!({"id": d1}))["items"][0];
    assert_eq!(a["id"], f1);
    assert_eq!(a["parent"], d1);
    assert_eq!((&a["uploaded"], &a["size"]), (&json!(true), &json!(3)));
    assert_eq!(a["content"], twake_core::util::md5_base64(b"one"));

    let from = m.ok("fp.anchor", json!({}))["anchor"].clone();
    m.server(&[
        file_doc("f1", "2-b", "d1", "b.txt", "one", false),
        file_doc("f2", "1-c", "d1", "c.txt", "see", false),
    ]);
    let c = m.ok("fp.changes", json!({"anchor": from}));
    let items: HashMap<u64, String> = c["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| (i["id"].as_u64().unwrap(), i["name"].to_string()))
        .collect();
    assert_eq!(items[&f1], "\"b.txt\"");
    assert_eq!(items.len(), 2);
    assert_ne!(c["anchor"], from);
    let again = m.ok("fp.changes", json!({"anchor": c["anchor"]}));
    assert_eq!(again["items"], json!([]));
    assert_eq!(
        m.code("fp.changes", json!({"anchor": "other.3"})),
        code::ANCHOR_EXPIRED
    );
    assert_eq!(m.code("fp.item", json!({"id": 999})), code::NO_SUCH_ITEM);
}

#[test]
fn pages_stand_on_their_own() {
    let mut m = Mac::new();
    let docs: Vec<Value> = (0..7)
        .map(|i| file_doc(&format!("p{i}"), "1-a", "d1", &format!("p{i}"), "x", false))
        .collect();
    m.server(&docs);
    let d1 = m.ino("d1");
    let (mut seen, mut after) = (Vec::new(), json!(0));
    while !after.is_null() {
        let v = m.ok("fp.children", json!({"id": d1, "after": after, "limit": 3}));
        seen.extend(v["items"].as_array().unwrap().clone());
        after = v["next"].clone();
    }
    assert_eq!(seen.len(), 8);
}

#[test]
fn a_new_file_is_queued_and_shown_at_once() {
    let mut m = Mac::new();
    let d1 = m.ino("d1");
    let path = m.gives("hello");
    let ask = json!({"template": "tpl-1", "parent": d1, "name": "e\u{301}te\u{301}.txt", "path": path,
        "mtime": 1000.5, "used": 1200.0, "extra": {"tags": "AQI="}});
    let item = m.ok("fp.create", ask)["item"].clone();
    assert_eq!(item["name"], "été.txt", "sent in NFC (ADR 020)");
    assert_eq!(
        (&item["uploaded"], &item["state"]),
        (&json!(false), &json!("pending"))
    );
    assert_eq!(
        (&item["mtime"], &item["used"]),
        (&json!(1000.5), &json!(1200.0))
    );
    assert_eq!(item["extra"], json!({"tags": "AQI="}));
    assert_eq!(m.queue(), ["upload"]);
    assert_eq!((m.exchange_files(), m.pending_files()), (0, 1));
    let ino = item["id"].as_u64().unwrap();
    assert_eq!(m.fetched(ino), "hello");

    // The answer was lost: asked again, with the same content or with a newer one.
    let path = m.gives("hello");
    let again = json!({"template": "tpl-1", "parent": d1, "name": "été.txt", "path": path});
    assert_eq!(m.ok("fp.create", again)["item"]["id"], ino);
    let path = m.gives("hello again");
    let again = json!({"template": "tpl-1", "parent": d1, "name": "été.txt", "path": path});
    assert_eq!(m.ok("fp.create", again)["item"]["id"], ino);
    assert_eq!(m.fetched(ino), "hello again");
    assert_eq!(m.queue(), ["upload"]);
    assert_eq!((m.exchange_files(), m.pending_files()), (0, 1));

    // Files on their way are not swept away.
    m.fs.changed(&m.store, &[]);
    assert_eq!(m.pending_files(), 1);
}

/// The service stopped between two steps of a creation: asked again, the missing steps are done.
#[test]
fn a_creation_asked_again_is_completed() {
    let mut m = Mac::new();
    for name in ["n.txt", "o.txt"] {
        let p = json!({"template": name, "parent": 1, "name": name, "path": m.gives("n")});
        m.ok("fp.create", p);
    }
    let p = json!({"template": "n.txt", "parent": 1, "name": "n.txt", "path": m.gives("n"),
        "mtime": 1000.5, "extra": {"tags": "AQI="}});
    let item = m.ok("fp.create", p)["item"].clone();
    assert_eq!(
        (&item["mtime"], &item["extra"]),
        (&json!(1000.5), &json!({"tags": "AQI="}))
    );
    // Thrown away before the system had time to tell.
    let p = json!({"template": "o.txt", "parent": "trash", "name": "o.txt", "path": m.gives("n")});
    assert_eq!(m.ok("fp.create", p)["item"]["parent"], "trash");
    assert_eq!(m.names(json!(1)), ["Docs", "Drives partagés", "n.txt"]);
}

/// Sent meanwhile, then changed by someone else: what is given again must not take the place of their version.
#[test]
fn a_creation_asked_again_does_not_erase_a_newer_version() {
    let mut m = Mac::new();
    let d1 = m.ino("d1");
    let p = |m: &Mac| json!({"template": "t", "parent": d1, "name": "n.txt", "path": m.gives("n")});
    let new = p(&m);
    let ino = m.ok("fp.create", new)["item"]["id"].as_u64().unwrap();
    m.sent(ino);
    let sent = file_doc("s1", "1-s", "d1", "n.txt", "n", false);
    m.store.adopt_remote(ino, &doc(&sent)).unwrap();
    m.server(&[file_doc("s1", "2-s", "d1", "n.txt", "theirs", false)]);
    let again = p(&m);
    assert_eq!(m.ok("fp.create", again)["item"]["id"], ino);
    m.store.plan("Alice").unwrap();
    let names = m.names(json!(d1));
    assert_eq!(names.len(), 3, "{names:?}");
    assert!(names[1].starts_with("n (conflit Alice"), "{names:?}");
    let n = m.store.node_by_ino(ino).unwrap().unwrap();
    assert_eq!(content_version(&n), twake_core::util::md5_base64(b"theirs"));
}

/// The system gives again a change that was not answered: a part of it left behind would be lost, or made twice.
#[test]
fn a_change_is_recorded_whole_or_not_at_all() {
    for table in ["ops", "replica_items"] {
        let mut m = Mac::new();
        m.server(&[file_doc("f2", "2-b", TRASH_DIR_ID, "t.txt", "t", true)]);
        let (d1, f1, f2) = (m.ino("d1"), m.ino("f1"), m.ino("f2"));
        let one = twake_core::util::md5_base64(b"one");
        let changes = |m: &Mac| {
            [
                (
                    "fp.create",
                    json!({"template": "t1", "parent": d1, "name": "n.txt", "path": m.gives("n")}),
                ),
                (
                    "fp.create",
                    json!({"template": "t2", "parent": d1, "name": "Sub", "dir": true}),
                ),
                (
                    "fp.modify",
                    json!({"id": f1, "fields": ["content"], "parent": d1, "name": "a.txt",
                    "path": m.gives("two"), "base": one}),
                ),
            ]
        };
        let back = json!({"id": f2, "fields": ["parent"], "parent": d1, "name": "t.txt"});
        let sql = |m: &mut Mac, sql: &str| {
            m.store
                .transaction(|tx| Ok(tx.execute_batch(sql)?))
                .unwrap()
        };
        sql(
            &mut m,
            &format!(
                "CREATE TRIGGER refused BEFORE INSERT ON {table} BEGIN SELECT RAISE(ABORT, 'no'); END"
            ),
        );
        for (method, p) in changes(&m) {
            assert_eq!(m.code(method, p), -32000, "{table}");
        }
        if table == "ops" {
            assert_eq!(m.code("fp.modify", back.clone()), -32000);
            assert_eq!(m.names(json!("trash")), ["t.txt"]);
        }
        assert_eq!(m.code("fp.delete", json!({"id": f1, "base": one})), -32000);
        assert_eq!(m.names(json!(d1)), ["a.txt"], "{table}");
        let n = m.store.node_by_ino(f1).unwrap().unwrap();
        assert_eq!((n.md5, n.local_content), (Some(one.clone()), false));
        assert_eq!(m.queue(), Vec::<String>::new());
        assert_eq!((m.exchange_files(), m.pending_files()), (0, 0));

        sql(&mut m, "DROP TRIGGER refused");
        for (method, p) in changes(&m) {
            m.ok(method, p);
        }
        m.ok("fp.modify", back);
        assert_eq!(m.names(json!(d1)), ["Sub", "a.txt", "n.txt", "t.txt"]);
        assert_eq!(m.fetched(f1), "two");
        m.gives_way(f1, "two");
        assert_eq!(m.names(json!(d1)), ["Sub", "n.txt", "t.txt"]);
    }
}

#[test]
fn what_this_mac_alone_knows_changes_piece_by_piece() {
    let mut m = Mac::new();
    let f1 = m.ino("f1");
    let mut set = |extra: Value| {
        m.ok("fp.modify", json!({"id": f1, "fields": [], "extra": extra}))["item"]["extra"].clone()
    };
    set(json!({"tags": "AQI=", "created": 5.5}));
    // The system only gives what changed: the rest stays.
    let both = json!({"tags": "AQI=", "created": 5.5, "hidden": true});
    assert_eq!(set(json!({"hidden": true})), both);
    assert_eq!(
        set(json!({"tags": null, "hidden": null})),
        json!({"created": 5.5})
    );
    assert_eq!(set(json!({"created": null})), Value::Null);
    assert_eq!(m.queue(), Vec::<String>::new());
}

#[test]
fn what_stays_on_this_mac() {
    let mut m = Mac::new();
    for p in [
        json!({"parent": 1, "name": ".DS_Store", "path": m.gives("x")}),
        json!({"parent": 1, "name": "lien", "link": "/tmp"}),
    ] {
        assert_eq!(m.code("fp.create", p), code::EXCLUDED);
    }
    let f1 = m.ino("f1");
    let rename = json!({"id": f1, "fields": ["name"], "parent": m.ino("d1"), "name": "a.tmp"});
    assert_eq!(m.code("fp.modify", rename), code::EXCLUDED);
    assert_eq!(m.queue(), Vec::<String>::new());
    assert_eq!(m.exchange_files(), 0);
}

#[test]
fn an_item_the_system_did_not_know_yet() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    // The same folder, the same content: the same item.
    let folder = m.ok(
        "fp.create",
        json!({"parent": 1, "name": "Docs", "dir": true}),
    );
    assert_eq!(folder["item"]["id"], d1);
    let same = json!({"parent": d1, "name": "a.txt", "path": m.gives("one")});
    assert_eq!(m.ok("fp.create", same)["item"]["id"], f1);
    let bare = json!({"parent": d1, "name": "a.txt"});
    assert_eq!(m.ok("fp.create", bare)["item"]["id"], f1);
    let unknown = json!({"parent": d1, "name": "z.txt"});
    assert_eq!(m.ok("fp.create", unknown)["item"], Value::Null);
    assert_eq!(m.queue(), Vec::<String>::new());
    // Another content: both are kept.
    let other = json!({"parent": d1, "name": "a.txt", "path": m.gives("two")});
    assert_ne!(m.ok("fp.create", other)["item"]["id"], f1);
    let (_plan, _) = m.store.plan("Alice").unwrap();
    let names = m.names(json!(d1));
    assert_eq!(names.len(), 2, "{names:?}");
    assert!(names[0].starts_with("a (conflit"), "{names:?}");
}

#[test]
fn nowhere_to_create() {
    let mut m = Mac::new();
    let d1 = m.ino("d1");
    let drives = m.ino(SHARED_DRIVES_DIR_ID);
    let p = json!({"parent": drives, "name": "x", "dir": true});
    assert_eq!(m.code("fp.create", p), code::CANNOT_SYNCHRONIZE);
    m.server(&[dir_doc("d1", "2-d", TRASH_DIR_ID, "Docs", true)]);
    let p = json!({"parent": d1, "name": "x.txt", "path": m.gives("x")});
    assert_eq!(m.code("fp.create", p), code::NO_SUCH_FOLDER);
    let f1 = m.ino("f1");
    let p = json!({"id": f1, "fields": ["parent"], "parent": 999, "name": "a.txt"});
    assert_eq!(m.code("fp.modify", p), code::NO_SUCH_FOLDER);
    assert_eq!(m.exchange_files(), 0);
}

#[test]
fn an_edit_is_queued_with_its_date() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let base = twake_core::util::md5_base64(b"one");
    let p = json!({"id": f1, "fields": ["content"], "parent": d1, "name": "a.txt",
        "path": m.gives("two"), "base": base, "mtime": 2000.25});
    let item = m.ok("fp.modify", p)["item"].clone();
    assert_eq!(
        (&item["uploaded"], &item["mtime"]),
        (&json!(false), &json!(2000.25))
    );
    assert_eq!(item["content"], twake_core::util::md5_base64(b"two"));
    assert_eq!(m.queue(), ["upload"]);
    assert_eq!(m.fetched(f1), "two");
    // Saved again before it was sent: only the last content is.
    let base = item["content"].clone();
    let p = json!({"id": f1, "fields": ["content"], "parent": d1, "name": "a.txt",
        "path": m.gives("three"), "base": base});
    m.ok("fp.modify", p);
    assert_eq!(m.queue(), ["upload"]);
    assert_eq!((m.pending_files(), m.exchange_files()), (1, 0));
    let (plan, _) = m.store.plan("Alice").unwrap();
    assert!(!plan.changed(), "{plan:?}");
}

#[test]
fn an_edit_made_on_an_older_version_keeps_both() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let base = twake_core::util::md5_base64(b"one");
    m.server(&[file_doc("f1", "2-b", "d1", "a.txt", "server", false)]);
    let p = json!({"id": f1, "fields": ["content"], "parent": d1, "name": "a.txt",
        "path": m.gives("mine"), "base": base});
    m.ok("fp.modify", p);
    m.store.plan("Alice").unwrap();
    let names = m.names(json!(d1));
    assert_eq!(names.len(), 2, "{names:?}");
    assert!(names[0].starts_with("a (conflit"), "{names:?}");
    let v = m.ok("fp.children", json!({"id": d1}));
    let copy = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] != f1)
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    assert_eq!(m.fetched(copy), "mine");
    let n = m.store.node_by_ino(f1).unwrap().unwrap();
    assert_eq!(content_version(&n), twake_core::util::md5_base64(b"server"));
}

/// Without it, the system takes the bytes on disk for the version of the answer, and the next edit silently erases the
/// server's one.
#[test]
fn tells_when_the_content_on_disk_is_not_the_one_of_the_answer() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let one = twake_core::util::md5_base64(b"one");
    let new = json!({"parent": d1, "name": "new.txt", "path": m.gives("new")});
    assert_eq!(m.ok("fp.create", new)["fetch"], false);
    let folder = json!({"parent": d1, "name": "Sub", "dir": true});
    assert_eq!(m.ok("fp.create", folder)["fetch"], false);
    let dates = |base: &str| json!({"id": f1, "fields": ["attrs"], "parent": d1, "name": "a.txt", "used": 5.0, "base": base});
    assert_eq!(m.ok("fp.modify", dates(&one))["fetch"], false);
    // Changed on the server, and the system does not know yet: only the date came from the Mac.
    m.server(&[file_doc("f1", "2-b", "d1", "a.txt", "server", false)]);
    let v = m.ok("fp.modify", dates(&one));
    assert_eq!(
        v["item"]["content"],
        twake_core::util::md5_base64(b"server")
    );
    assert_eq!(v["fetch"], true);
    // A version the service never gave (`beforeFirstSyncComponent`).
    assert_eq!(m.ok("fp.modify", dates(""))["fetch"], true);
    let edit = json!({"id": f1, "fields": ["content"], "parent": d1, "name": "a.txt",
        "path": m.gives("mine"), "base": twake_core::util::md5_base64(b"server")});
    assert_eq!(m.ok("fp.modify", edit)["fetch"], false);
    let rename =
        json!({"id": d1, "fields": ["name"], "parent": 1, "name": "Papiers", "base": "dir"});
    assert_eq!(m.ok("fp.modify", rename)["fetch"], false);
}

#[test]
fn an_edit_wins_over_a_deletion_made_elsewhere() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let base = twake_core::util::md5_base64(b"one");
    m.server(&[file_doc("f1", "2-b", TRASH_DIR_ID, "a.txt", "one", true)]);
    let p = json!({"id": f1, "fields": ["content"], "parent": d1, "name": "a.txt",
        "path": m.gives("mine"), "base": base});
    let item = m.ok("fp.modify", p)["item"].clone();
    assert_eq!(item["parent"], d1);
    assert_eq!(m.fetched(f1), "mine");
    assert_eq!(m.names(json!("trash")), Vec::<String>::new());
    assert!(m.queue().contains(&"restore".to_owned()), "{:?}", m.queue());

    // Its folder is gone too: « Récupérés ».
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    m.server(&[
        dir_doc("d1", "2-d", TRASH_DIR_ID, "Docs", true),
        file_doc("f1", "2-b", "d1", "a.txt", "one", true),
    ]);
    let p = json!({"id": f1, "fields": ["content"], "parent": d1, "name": "a.txt",
        "path": m.gives("mine")});
    let item = m.ok("fp.modify", p)["item"].clone();
    let folder = item["parent"].as_u64().unwrap();
    assert_eq!(
        m.ok("fp.item", json!({"id": folder}))["item"]["name"],
        "Récupérés"
    );
    assert_eq!(m.fetched(f1), "mine");
}

/// Told that the item no longer exists, the system deletes the file from the disk, with the edit it has just given.
#[test]
fn an_edit_of_a_file_that_is_gone_is_kept() {
    let mut m = Mac::new();
    let docs = [
        dir_doc("e1", "1-e", "r1", "Plans", false),
        file_doc("e2", "1-e", "e1", "p.txt", "plan", false),
        file_doc("e3", "1-e", "r1", "autre.txt", "x", false),
    ];
    m.drive(&drive_feed("s1"), &docs);
    let (r1, r2, e1) = (m.ino("r1"), m.ino("r2"), m.ino("e1"));
    let (e2, e3, g2) = (m.ino("e2"), m.ino("e3"), m.ino("g2"));
    // Someone else deletes them while they are being edited here.
    let gone = |id: &str| json!({"id": id, "seq": "2", "deleted": true});
    m.drive(&drive_feed("s1"), &[gone("e2"), gone("e1"), gone("e3")]);
    m.drive(&drive_feed("s2"), &[gone("g2")]);
    let edit = |m: &mut Mac, id: u64, parent: u64, name: &str, text: &str| {
        let p = json!({"id": id, "fields": ["content"], "parent": parent, "name": name,
            "path": m.gives(text), "base": "x"});
        assert_eq!(m.code("fp.modify", p), code::NO_SUCH_ITEM);
    };
    // The second time, the answer was lost; the third, the file was saved again meanwhile.
    for text in ["mine", "mine", "mine again"] {
        edit(&mut m, e3, r1, "autre.txt", text);
        let list = m.ok("fp.children", json!({"id": r1}))["items"].clone();
        assert_eq!(list.as_array().unwrap().len(), 1, "{list}");
        assert_eq!(list[0]["name"], "autre.txt");
        assert_eq!(m.fetched(list[0]["id"].as_u64().unwrap()), text);
    }
    assert_eq!(m.queue(), ["upload"]);
    // Its folder is gone too, or nothing can be created there: « Récupérés ».
    edit(&mut m, e2, e1, "p.txt", "my plan");
    edit(&mut m, g2, r2, "r.txt", "my r");
    let top = m.ok("fp.children", json!({"id": 1}))["items"].clone();
    let recovered = top
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["name"] == "Récupérés")
        .unwrap()["id"]
        .clone();
    let names = m.names(recovered);
    assert_eq!(names.len(), 2, "{names:?}");
    assert!(names[0].starts_with("p (récupéré "), "{names:?}");
    assert!(names[1].starts_with("r (récupéré "), "{names:?}");
    assert_eq!(m.exchange_files(), 0);
    // Nothing to keep in a change without a content.
    let p = json!({"id": e3, "fields": ["name"], "parent": r1, "name": "b.txt"});
    assert_eq!(m.code("fp.modify", p), code::NO_SUCH_ITEM);
    assert_eq!(m.names(json!(r1)), ["autre.txt"]);
}

#[test]
fn renames_and_moves() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let p = json!({"id": f1, "fields": ["name", "parent"], "parent": 1, "name": "b.txt"});
    let item = m.ok("fp.modify", p)["item"].clone();
    assert_eq!(
        (&item["parent"], &item["name"]),
        (&json!(1), &json!("b.txt"))
    );
    assert_eq!(m.queue(), ["move"]);
    // Only the date changed on this Mac, and the item was moved elsewhere meanwhile: not moved back.
    let p = json!({"id": f1, "fields": ["attrs"], "parent": d1, "name": "a.txt", "used": 5.0});
    let item = m.ok("fp.modify", p)["item"].clone();
    assert_eq!((&item["parent"], &item["used"]), (&json!(1), &json!(5.0)));
    assert_eq!(m.queue(), ["move"]);
    // The structure of the account stays as it is.
    let drives = m.ino(SHARED_DRIVES_DIR_ID);
    let p = json!({"id": drives, "fields": ["name"], "parent": 1, "name": "Autre"});
    assert_eq!(m.ok("fp.modify", p)["item"]["name"], "Drives partagés");
    let p = json!({"id": f1, "fields": ["parent"], "parent": drives, "name": "b.txt"});
    assert_eq!(m.ok("fp.modify", p)["item"]["parent"], 1);
    assert_eq!(m.queue(), ["move"]);
}

#[test]
fn a_read_only_drive_stays_as_it_is() {
    let mut m = Mac::new();
    let (r1, r2, g2) = (m.ino("r1"), m.ino("r2"), m.ino("g2"));
    let drives = m.ino(SHARED_DRIVES_DIR_ID);
    for (id, read_only, fixed) in [
        (1, false, true),
        (drives, true, true), // nothing can be put directly in « Drives partagés »
        (r1, false, true),
        (r2, true, true),
        (g2, true, false),
    ] {
        let item = m.ok("fp.item", json!({"id": id}))["item"].clone();
        assert_eq!(
            (&item["read_only"], &item["fixed"]),
            (&json!(read_only), &json!(fixed)),
            "{item}"
        );
    }
    // « Drives partagés » only exists here. Without a date, the Finder would show 1970.
    let item = m.ok("fp.item", json!({"id": drives}))["item"].clone();
    assert_eq!(item["mtime"], 1798139449.0);
    for p in [
        json!({"id": g2, "fields": ["name"], "parent": r2, "name": "s.txt"}),
        json!({"id": g2, "fields": ["parent"], "parent": 1, "name": "r.txt"}),
        json!({"id": g2, "fields": ["parent"], "parent": "trash", "name": "r.txt"}),
        json!({"id": r1, "fields": ["parent"], "parent": "trash", "name": "Équipe"}),
        json!({"id": g2, "fields": ["exec"], "parent": r2, "name": "r.txt", "exec": true}),
    ] {
        let before = m.ok("fp.item", json!({"id": p["id"]}));
        assert_eq!(m.ok("fp.modify", p)["item"], before["item"], "put back");
    }
    let p = json!({"parent": r2, "name": "x.txt", "path": m.gives("x")});
    assert_eq!(m.code("fp.create", p), code::CANNOT_SYNCHRONIZE);
    for id in [g2, r1] {
        let p = json!({"id": id, "recursive": true});
        assert_eq!(m.code("fp.delete", p), code::DELETION_REJECTED);
    }
    assert_eq!(m.queue(), Vec::<String>::new());
    // An edit is never lost: taken, and the engine deals with the refusal of the server.
    let p = json!({"id": g2, "fields": ["content"], "path": m.gives("mine")});
    m.ok("fp.modify", p);
    assert_eq!(m.fetched(g2), "mine");
    assert_eq!(m.queue(), ["upload"]);
}

#[test]
fn a_name_the_server_alone_can_hold() {
    let mut m = Mac::new();
    m.server(&[file_doc("f2", "1-a", "d1", "a/b.txt", "x", false)]);
    let f2 = m.ino("f2");
    let shown = m.ok("fp.item", json!({"id": f2}))["item"]["name"].clone();
    assert_ne!(shown, "a/b.txt");
    let p = json!({"id": f2, "fields": ["parent", "name"], "parent": 1, "name": shown});
    m.ok("fp.modify", p);
    assert_eq!(m.store.node_by_ino(f2).unwrap().unwrap().name, "a/b.txt");
}

/// Sent decomposed by another Mac, for example. The system gives its own form back: not a new name (ADR 020 § 1).
#[test]
fn a_decomposed_name_of_the_server_stays() {
    let (at_twake, here) = ("e\u{301}te\u{301}.txt", "été.txt");
    let mut m = Mac::new();
    m.server(&[file_doc("f2", "1-a", "d1", at_twake, "x", false)]);
    let (d1, f2) = (m.ino("d1"), m.ino("f2"));
    let to = |m: &mut Mac, parent: Value| {
        let p = json!({"id": f2, "fields": ["parent", "name"], "parent": parent, "name": here});
        m.ok("fp.modify", p);
        m.store.node_by_ino(f2).unwrap().unwrap()
    };
    assert_eq!(to(&mut m, json!(1)).name, at_twake);
    to(&mut m, json!("trash"));
    m.server(&[file_doc("f2", "2-b", TRASH_DIR_ID, at_twake, "x", true)]);
    assert_eq!(to(&mut m, json!(d1)).name, at_twake, "put back");
}

/// macOS takes « a.txt » and « A.txt » for one name. The number one of them has here never goes to Twake (ADR 020 § 6).
#[test]
fn a_number_stays_on_this_mac() {
    let (at_twake, here) = ("A.txt", "A (2).txt");
    let mut m = Mac::new();
    m.server(&[
        file_doc("f2", "1-a", "d1", at_twake, "x", false),
        file_doc("f3", "1-a", "d1", "a.TXT", "z", false),
    ]);
    let (d1, f2, f3) = (m.ino("d1"), m.ino("f2"), m.ino("f3"));
    assert_eq!(m.names(json!(d1)), [here, "a (3).TXT", "a.txt"]);
    // Names shown, then known to Twake, once the system has called an item `name`.
    let named = |m: &mut Mac, id: u64, parent: Value, name: &str| -> [String; 2] {
        let p = json!({"id": id, "fields": ["parent", "name"], "parent": parent, "name": name});
        let shown = m.ok("fp.modify", p)["item"]["name"].clone();
        let n = m.store.node_by_ino(id).unwrap().unwrap();
        [shown.as_str().unwrap().to_owned(), n.name]
    };
    let call = |m: &mut Mac, parent: Value, name: &str| named(m, f2, parent, name);
    assert_eq!(named(&mut m, f3, json!(d1), "b.txt"), ["b.txt", "b.txt"]);
    m.sent(f3);
    // Found on the disk by a system that lost its own list: not another file.
    let p = json!({"parent": d1, "name": here, "path": m.gives("x")});
    assert_eq!(m.ok("fp.create", p)["item"]["id"], f2);
    // Saved as most applications do, a new file in the place of the old one: the system gives the name with it.
    let p = json!({"id": f2, "fields": ["name", "content"], "parent": d1, "name": here, "path": m.gives("y")});
    assert_eq!(m.ok("fp.modify", p)["item"]["name"], here);
    assert_eq!(m.queue(), ["upload"], "nothing to rename");
    // To the trash, where the server gives it a number of its own, and back.
    call(&mut m, json!("trash"), here);
    m.sent(f2);
    let there = file_doc("f2", "2-b", TRASH_DIR_ID, "A.txt (123456789)", "y", true);
    m.server(&[there]);
    assert_eq!(call(&mut m, json!(d1), here), [here, at_twake]);
    // « a.txt » is gone, and the user gives the name back.
    m.server(&[file_doc("f1", "2-b", TRASH_DIR_ID, "a.txt", "one", true)]);
    assert_eq!(call(&mut m, json!(d1), at_twake), [at_twake, at_twake]);
    // The same name, chosen by the user this time.
    assert_eq!(call(&mut m, json!(d1), here), [here, here]);
}

#[test]
fn the_trash() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    // To the trash.
    let p = json!({"id": f1, "fields": ["parent"], "parent": "trash", "name": "a.txt"});
    assert_eq!(m.ok("fp.modify", p)["item"]["parent"], "trash");
    assert_eq!(m.names(json!("trash")), ["a.txt"]);
    assert_eq!(m.names(json!(d1)), Vec::<String>::new());
    assert_eq!(m.queue(), ["trash"]);
    // Put back before it was sent: nothing to send.
    let p = json!({"id": f1, "fields": ["parent"], "parent": d1, "name": "a.txt"});
    assert_eq!(m.ok("fp.modify", p)["item"]["parent"], d1);
    assert_eq!(m.queue(), Vec::<String>::new());
    // But for the name it was given just before.
    for (parent, name) in [
        (json!(d1), "b.txt"),
        (json!("trash"), "b.txt"),
        (json!(d1), "b.txt"),
    ] {
        let p = json!({"id": f1, "fields": ["parent", "name"], "parent": parent, "name": name});
        assert_eq!(m.ok("fp.modify", p)["item"]["name"], "b.txt");
    }
    assert_eq!(m.queue(), ["move"]);
    m.renames(f1, "one", d1, "a.txt");
    m.sent(f1);
    m.end_of_cycle();
    // Deleted at Twake, put back here: restored there.
    m.server(&[file_doc("f1", "2-b", TRASH_DIR_ID, "a.txt", "one", true)]);
    assert_eq!(m.names(json!("trash")), ["a.txt"]);
    let p = json!({"id": f1, "fields": ["parent"], "parent": d1, "name": "a.txt"});
    m.ok("fp.modify", p);
    assert!(m.queue().contains(&"restore".to_owned()), "{:?}", m.queue());
    assert_eq!(m.names(json!("trash")), Vec::<String>::new());
}

/// The Finder knows where an item comes from by its name in the trash: the one it gave must stay.
#[test]
fn a_name_already_taken_in_the_trash() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    m.server(&[file_doc("f0", "2-b", TRASH_DIR_ID, "a.txt", "0", true)]);
    let p = json!({"id": f1, "fields": ["parent", "name"], "parent": "trash", "name": "a 2.txt"});
    assert_eq!(m.ok("fp.modify", p)["item"]["name"], "a 2.txt");
    m.sent(f1);
    let there = file_doc("f1", "2-b", TRASH_DIR_ID, "a.txt (123456789)", "one", true);
    m.store.adopt_trashed(f1, &doc(&there)).unwrap();
    m.server(&[there]);
    assert_eq!(m.names(json!("trash")), ["a 2.txt", "a.txt"]);
    // Renamed there by the system, which settles a clash that way.
    let p = json!({"id": f1, "fields": ["name"], "parent": "trash", "name": "a 3.txt"});
    assert_eq!(m.ok("fp.modify", p)["item"]["name"], "a 3.txt");
    assert_eq!(m.queue(), Vec::<String>::new(), "nothing to tell Twake");
    // « Remettre »: its own name again, and only the restore to send.
    let p = json!({"id": f1, "fields": ["parent", "name"], "parent": d1, "name": "a.txt"});
    assert_eq!(m.ok("fp.modify", p)["item"]["name"], "a.txt");
    m.sent(f1);
    let back = file_doc("f1", "3-c", "d1", "a.txt", "one", false);
    m.store.adopt_remote(f1, &doc(&back)).unwrap();
    m.server(&[back]);
    assert_eq!(m.names(json!(d1)), ["a.txt"]);
    let n = m.store.node_by_ino(f1).unwrap().unwrap();
    assert!(!n.local_moved, "nothing left to rename");
    // The name in the trash does not outlive its stay there.
    m.server(&[file_doc("f1", "4-d", TRASH_DIR_ID, "c.txt", "one", true)]);
    assert_eq!(m.names(json!("trash")), ["a.txt", "c.txt"]);
}

/// « Remettre » is a move and nothing else: the item comes with the name the Finder gave it in the trash.
#[test]
fn put_back_by_the_finder_under_its_own_name() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let given = "a 19.28.02.txt";
    let trash = json!({"id": f1, "fields": ["parent", "name"], "parent": "trash", "name": given});
    let back = json!({"id": f1, "fields": ["parent"], "parent": d1, "name": given});
    // Before Twake heard of it.
    m.ok("fp.modify", trash.clone());
    assert_eq!(m.ok("fp.modify", back.clone())["item"]["name"], "a.txt");
    assert_eq!(m.queue(), Vec::<String>::new());
    // After.
    m.ok("fp.modify", trash.clone());
    m.sent(f1);
    let there = file_doc("f1", "2-b", TRASH_DIR_ID, "a.txt (123456789)", "one", true);
    m.store.adopt_trashed(f1, &doc(&there)).unwrap();
    m.server(&[there]);
    assert_eq!(m.ok("fp.modify", back.clone())["item"]["name"], "a.txt");
    let n = m.store.node_by_ino(f1).unwrap().unwrap();
    assert_eq!((n.name.as_str(), n.trashed), ("a.txt", false));
    // Another « a.txt » came meanwhile: both stay, under two names.
    m.ok("fp.modify", trash);
    m.server(&[file_doc("f9", "1-a", "d1", "a.txt", "new", false)]);
    assert_eq!(m.ok("fp.modify", back)["item"]["name"], given);
    assert_eq!(m.names(json!(d1)), [given, "a.txt"]);
}

/// The server adds a number to a name already taken in its trash. After the extension, it would hide the type.
#[test]
fn a_name_made_unique_by_the_server_in_its_trash() {
    let mut m = Mac::new();
    m.server(&[
        file_doc("f3", "2-b", TRASH_DIR_ID, "b.txt (123456789)", "x", true),
        dir_doc("d3", "2-b", TRASH_DIR_ID, "V1.2 (123456789)", true),
        file_doc("f4", "2-b", TRASH_DIR_ID, "facture (2026)", "x", true),
    ]);
    let shown = ["V1.2 (123456789)", "b (123456789).txt", "facture (2026)"];
    assert_eq!(m.names(json!("trash")), shown);
    // Taken out as it is shown: back under its own name, as the server does.
    let d1 = m.ino("d1");
    for (id, name, own) in [
        ("f3", shown[1], "b.txt"),
        ("d3", shown[0], "V1.2"),
        ("f4", shown[2], "facture (2026)"),
    ] {
        let p = json!({"id": m.ino(id), "fields": ["parent"], "parent": d1, "name": name});
        assert_eq!(m.ok("fp.modify", p)["item"]["name"], own);
    }
    // Trashed here, such a name is the user's own, with or without the time the Finder adds in the trash.
    let own = "n (123456789)";
    m.server(&[file_doc("f5", "1-a", "d1", own, "x", false)]);
    let f5 = m.ino("f5");
    for given in [own, "n (123456789) 19.28.02"] {
        for to in [json!("trash"), json!(d1)] {
            let p = json!({"id": f5, "fields": ["parent"], "parent": to, "name": given});
            m.ok("fp.modify", p);
        }
        assert!(m.names(json!(d1)).contains(&own.to_owned()), "{given}");
    }
}

/// In the drive of someone else, the server only says « no longer there »: the trash shows what this Mac deleted.
#[test]
fn what_this_mac_deleted_in_a_shared_drive() {
    let mut m = Mac::new();
    let s1 = drive_feed("s1");
    let docs = [
        dir_doc("e1", "1-e", "r1", "Plans", false),
        file_doc("e2", "1-e", "e1", "p.txt", "plan", false),
        file_doc("e3", "1-e", "r1", "autre.txt", "x", false),
    ];
    m.drive(&s1, &docs);
    let (r1, e1, e2) = (m.ino("r1"), m.ino("e1"), m.ino("e2"));
    let p = json!({"id": e1, "fields": ["parent"], "parent": "trash", "name": "Plans"});
    m.ok("fp.modify", p);
    m.sent(e1);
    let there = dir_doc("e1", "2-e", TRASH_DIR_ID, "Plans", true);
    m.store.adopt_trashed(e1, &doc(&there)).unwrap();
    // Someone else deletes « autre.txt ».
    let gone = |id: &str| json!({"id": id, "seq": "2", "deleted": true});
    m.drive(&s1, &[gone("e2"), gone("e1"), gone("e3")]);
    assert_eq!(m.names(json!("trash")), ["Plans"]);
    assert_eq!(m.names(json!(e1)), ["p.txt"], "with what it holds");
    assert_eq!(m.names(json!(r1)), Vec::<String>::new());
    // « Remettre »: restored at the owner's, and the same items for the system.
    let p = json!({"id": e1, "fields": ["parent"], "parent": r1, "name": "Plans"});
    assert_eq!(m.ok("fp.modify", p)["item"]["parent"], r1);
    assert!(m.queue().contains(&"restore".to_owned()), "{:?}", m.queue());
    m.sent(e1);
    m.store.adopt_remote(e1, &doc(&docs[0])).unwrap();
    m.drive(&s1, &docs[..2]);
    assert_eq!(m.names(json!(r1)), ["Plans"]);
    assert_eq!((m.ino("e1"), m.ino("e2")), (e1, e2));
    let item = m.ok("fp.item", json!({"id": e2}))["item"].clone();
    assert_eq!(
        (&item["parent"], &item["state"]),
        (&json!(e1), &Value::Null)
    );
}

#[test]
fn emptying_the_trash_deletes_nothing_at_twake() {
    let mut m = Mac::new();
    m.server(&[file_doc("f1", "2-b", TRASH_DIR_ID, "a.txt", "one", true)]);
    let f1 = m.ino("f1");
    m.ok("fp.delete", json!({"id": f1}));
    assert_eq!(m.names(json!("trash")), Vec::<String>::new());
    assert_eq!(m.queue(), Vec::<String>::new());
    assert_eq!(m.code("fp.item", json!({"id": f1})), code::NO_SUCH_ITEM);
    m.ok("fp.delete", json!({"id": f1}));
    m.ok("fp.delete", json!({"id": 999}));

    // A folder goes in one request: the system wants to hear about each item it held.
    m.server(&[
        dir_doc("d1", "2-d", TRASH_DIR_ID, "Docs", true),
        file_doc("f2", "2-b", "d1", "b.txt", "two", true),
    ]);
    let (d1, f2) = (m.ino("d1"), m.ino("f2"));
    let from = m.ok("fp.anchor", json!({}))["anchor"].clone();
    m.ok("fp.delete", json!({"id": d1, "recursive": true}));
    m.fs.changed(&m.store, &[]);
    let told = m.ok("fp.changes", json!({"anchor": from}))["deleted"].clone();
    assert_eq!(told, json!([d1, f2]));
    assert_eq!(m.queue(), Vec::<String>::new());

    // The application explains it: once for all that went together.
    let said = |m: &Mac| -> Vec<String> {
        let all = m.store.activity_since(0, 100).unwrap();
        all.into_iter().map(|a| a.kind).collect()
    };
    assert_eq!(said(&m), ["trash_emptied"]);
    *m.fs.emptied.lock().unwrap() -= 3600.0;
    m.server(&[file_doc("f3", "2-b", TRASH_DIR_ID, "c.txt", "three", true)]);
    let f3 = m.ino("f3");
    m.ok("fp.delete", json!({"id": f3}));
    assert_eq!(said(&m), ["trash_emptied", "trash_emptied"]);
}

/// The system may ask for the deletion several seconds after the user emptied the trash.
#[test]
fn an_item_restored_at_twake_while_the_trash_is_emptied_stays() {
    let mut m = Mac::new();
    m.server(&[
        file_doc("f1", "2-b", TRASH_DIR_ID, "a.txt", "one", true),
        dir_doc("d2", "2-d", TRASH_DIR_ID, "Notes", true),
        file_doc("f2", "2-b", "d2", "b.txt", "two", true),
    ]);
    let items = [m.ino("f1"), m.ino("d2")];
    let item = |m: &mut Mac, id: u64| m.ok("fp.item", json!({"id": id}))["item"].clone();
    let known = items.map(|id| item(&mut m, id));
    m.server(&[
        file_doc("f1", "3-c", ROOT_DIR_ID, "a.txt", "one", false),
        dir_doc("d2", "3-d", ROOT_DIR_ID, "Notes", false),
        file_doc("f2", "3-b", "d2", "b.txt", "two", false),
    ]);
    for (id, known) in items.into_iter().zip(known) {
        let ask = |was: &Value| json!({"id": id, "recursive": true, "meta": was["meta"]});
        assert_eq!(m.code("fp.delete", ask(&known)), code::DELETION_REJECTED);
        assert_eq!(m.queue(), Vec::<String>::new());
        let now = item(&mut m, id);
        assert_eq!(
            (&known["parent"], &now["parent"]),
            (&json!("trash"), &json!(1))
        );
        // Deleted from its folder, it goes to the trash of Twake.
        m.ok("fp.delete", ask(&now));
        assert_eq!(m.queue(), ["trash"]);
        m.sent(id);
    }
}

#[test]
fn a_direct_deletion_goes_to_the_twake_trash() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    assert_eq!(m.code("fp.delete", json!({"id": d1})), code::NOT_EMPTY);
    m.ok("fp.delete", json!({"id": f1}));
    assert_eq!(m.queue(), ["trash"]);
    assert_eq!(
        m.names(json!("trash")),
        Vec::<String>::new(),
        "not in the Mac's trash"
    );
    // The folder too: one deletion for all, as `rm -r` on Linux.
    m.ok("fp.delete", json!({"id": d1}));
    assert_eq!(m.queue(), ["trash"]);
    let drives = m.ino(SHARED_DRIVES_DIR_ID);
    let p = json!({"id": drives, "recursive": true});
    assert_eq!(m.code("fp.delete", p), code::DELETION_REJECTED);
}

/// macOS does not say that a file was renamed over another one: it asks to delete that one, then to give its name to the
/// first, or to create it when it had not told about it yet. For Twake it is one document, as on Linux and Windows.
#[test]
fn a_file_renamed_over_another_one_is_a_new_version_of_it() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    m.api("pin", json!({"path": "/Docs/a.txt"}));

    // Not told about yet.
    m.gives_way(f1, "one");
    assert_eq!(m.names(json!(d1)), Vec::<String>::new());
    let ask =
        |m: &Mac| json!({"template": "t", "parent": d1, "name": "a.txt", "path": m.gives("two")});
    let p = ask(&m);
    let item = m.ok("fp.create", p)["item"].clone();
    let two = item["id"].as_u64().unwrap();
    assert_eq!(m.ino("f1"), two, "under the number macOS knows now");
    assert_eq!(
        (&item["name"], &item["pinned"]),
        (&json!("a.txt"), &json!(true))
    );
    let p = ask(&m);
    assert_eq!(m.ok("fp.create", p)["item"]["id"], two, "asked again");
    assert_eq!(m.queue(), ["upload"]);
    assert_eq!(m.fetched(two), "two");

    // Told about, and not sent yet; from another folder.
    let three = m.creates(1, "neuf", "three");
    m.gives_way(two, "two");
    m.renames(three, "three", d1, "a.txt");
    assert_eq!(m.ino("f1"), three);
    assert_eq!(m.names(json!(1)), ["Docs", "Drives partagés"]);
    assert_eq!(m.names(json!(d1)), ["a.txt"]);
    assert_eq!(m.queue(), ["upload"]);
    assert_eq!(m.pending_files(), 1, "the only content that counts");
    assert_eq!(m.fetched(three), "three");

    // Under a name Twake does not know yet, or that this Mac alone gives.
    m.sent(three);
    m.renames(three, "three", d1, "b.txt");
    m.gives_way(three, "three");
    let four = m.creates(d1, "b.txt", "four");
    let n = m.store.node_by_ino(four).unwrap().unwrap();
    assert_eq!((&*n.id, &*n.name), ("f1", "b.txt"));
    let mut queue = m.queue();
    queue.sort();
    assert_eq!(queue, ["move", "upload"]);
    m.server(&[
        file_doc("f2", "1-a", "d1", "c.txt", "x", false),
        file_doc("f3", "1-a", "d1", "C.txt", "y", false),
    ]);
    let (f3, here) = (m.ino("f3"), "C (2).txt");
    assert_eq!(m.names(json!(d1)), [here, "b.txt", "c.txt"]);
    m.gives_way(f3, "y");
    let five = m.creates(d1, here, "five");
    let n = m.store.node_by_ino(five).unwrap().unwrap();
    assert_eq!((&*n.id, &*n.name), ("f3", "C.txt"));
    m.server(&[]);
    assert_eq!(m.names(json!(d1)), [here, "b.txt", "c.txt"]);
}

/// Twake has the file already: it needs the content once more, for the other document.
#[test]
fn a_file_of_twake_renamed_over_another_one() {
    let twake = || {
        twake(|mut s| {
            let answer = b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\ntwo";
            s.write_all(answer).unwrap();
        })
    };
    // Where macOS has it, or else at Twake. When neither has it, the user has a new document, and the old one is in the
    // trash: nothing is lost.
    for (here, server, over) in [
        ("two", None, true),
        ("another version", Some(twake()), true),
        ("another version", None, false),
    ] {
        let mut m = Mac::with(server);
        m.drive(
            &drive_feed("s1"),
            &[file_doc("g1", "1-a", "r1", "neuf", "two", false)],
        );
        let (d1, f1, g1) = (m.ino("d1"), m.ino("f1"), m.ino("g1"));
        let root = m.dir.join("TwakeDrive-Pro");
        std::fs::create_dir_all(root.join("Docs")).unwrap();
        std::fs::write(root.join("Docs/a.txt"), here).unwrap(); // macOS asks once it is done on the disk
        m.ok("fp.folder", json!({"path": root, "enabled": true}));

        m.gives_way(f1, "one");
        m.renames(g1, "two", d1, "a.txt");
        assert_eq!(m.names(json!(d1)), ["a.txt"]);
        let ops = m.store.ops(true).unwrap();
        let left = ops.iter().find(|o| o.kind == "trash").unwrap();
        if over {
            assert_eq!(m.ino("f1"), g1);
            assert_eq!(m.fetched(g1), "two");
            assert_eq!((left.remote_id.as_deref(), ops.len()), (Some("g1"), 2));
        } else {
            assert_eq!((m.ino("f1"), m.ino("g1"), left.ino), (f1, g1, f1));
        }
        assert_eq!(
            (m.exchange_files(), m.pending_files()),
            (0, usize::from(over))
        );
    }
}

#[test]
fn a_new_file_under_the_name_of_a_deleted_one() {
    // The deletion is on its way to Twake.
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    m.gives_way(f1, "one");
    m.store.release_held_trash("d1", "a.txt", 0).unwrap();
    let new = m.creates(d1, "a.txt", "two");
    assert_eq!(m.ino("f1"), f1);
    assert_eq!(m.queue(), ["trash", "upload"]);
    // It waits when reading the new content may take a while.
    m.gives_way(new, "two");
    let new = m.creates(d1, "a.txt", "three"); // never sent: nothing to replace
    assert_eq!(m.queue(), ["trash", "upload"]);
    m.shared.inflight.lock().unwrap().insert(new);
    m.gives_way(new, "three");
    let gone = m.dir.join("exchange/gone");
    let p = json!({"parent": d1, "name": "a.txt", "path": gone});
    m.call("fp.create", p).unwrap_err();
    let held = m
        .store
        .ops_of(new)
        .unwrap()
        .into_iter()
        .find(|o| o.kind == "trash");
    assert!(held.unwrap().not_before > now_s() + 60.0);
    // In the trash of the Mac, from where the user may take it out.
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let p = json!({"id": f1, "fields": ["parent"], "parent": "trash", "name": "a.txt"});
    m.ok("fp.modify", p);
    m.creates(d1, "a.txt", "two");
    assert_eq!(m.ino("f1"), f1);
    assert_eq!(m.names(json!("trash")), ["a.txt"]);
    // One created and thrown away at once goes through the root, but takes nobody's place there.
    let mut m = Mac::new();
    m.server(&[file_doc("f2", "1-a", ROOT_DIR_ID, "b.txt", "one", false)]);
    let f2 = m.ino("f2");
    m.gives_way(f2, "one");
    let path = m.gives("two");
    let p = json!({"parent": "trash", "name": "b.txt", "path": path});
    m.ok("fp.create", p);
    assert_eq!(m.ino("f2"), f2);
    // A folder is no version of a file.
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    m.gives_way(f1, "one");
    m.ok(
        "fp.create",
        json!({"parent": d1, "name": "a.txt", "dir": true}),
    );
    assert_eq!(
        (m.ino("f1"), m.queue()),
        (f1, vec!["trash".into(), "mkdir".into()])
    );
}

/// macOS names the other file once the deletion is answered, which takes seconds on a busy Mac. That file already has the place
/// on the disk: the deletion waits for it, and no other deletion does.
#[test]
fn a_deletion_waits_for_the_file_that_has_the_place() {
    let mut m = Mac::new();
    m.server(&[
        file_doc("f2", "1-a", "d1", "b.txt", "two", false),
        file_doc("f3", "1-a", "d1", "c.txt", "three", false),
    ]);
    let (f1, f2, f3) = (m.ino("f1"), m.ino("f2"), m.ino("f3"));
    let docs = m.dir.join("TwakeDrive-Pro/Docs");
    std::fs::create_dir_all(docs.join("c.txt")).unwrap(); // a folder is no version of a file
    std::fs::write(docs.join("a.txt"), "new").unwrap();
    let p = json!({"path": docs.parent(), "enabled": true});
    m.ok("fp.folder", p);
    m.gives_way(f2, "two"); // before, and after
    m.gives_way(f1, "one");
    m.gives_way(f3, "three");
    let waits = [f1, f2, f3].map(|ino| {
        let ops = m.store.ops_of(ino).unwrap();
        ops.iter().find(|o| o.kind == "trash").unwrap().not_before - now_s()
    });
    assert!(
        waits[0] > 60.0 && waits[1] < 10.0 && waits[2] < 10.0,
        "{waits:?}"
    );
}

/// A program renamed a file, then wrote another one under its first name: macOS calls that one the document, and may forget the
/// renamed file.
#[test]
fn a_file_left_where_the_document_was_is_noticed() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let root = m.dir.join("TwakeDrive-Pro");
    std::fs::create_dir_all(root.join("Docs")).unwrap();
    m.ok("fp.folder", json!({"path": root, "enabled": true}));
    let old = root.join("Docs/old.txt");
    std::fs::write(&old, "one").unwrap();
    m.renames(f1, "one", d1, "old.txt");

    let seen = || std::fs::metadata(&old).unwrap();
    let before = seen();
    std::thread::sleep(Duration::from_millis(20)); // the clock of a disk is coarse
    let p = json!({"id": f1, "fields": ["name"], "parent": d1, "name": "a.txt", "path": m.gives("two"),
        "base": version("one")});
    m.ok("fp.modify", p);
    let after = seen();
    assert_ne!(
        (after.ctime(), after.ctime_nsec()),
        (before.ctime(), before.ctime_nsec())
    );
    assert_eq!(after.modified().unwrap(), before.modified().unwrap());
}

/// Twake has a version that the Mac did not know when it deleted, or replaced, the file: it is not lost.
#[test]
fn a_version_this_mac_never_had_stays() {
    let newer = || [file_doc("f1", "2-b", "d1", "a.txt", "server", false)];
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    m.server(&newer());
    m.gives_way(f1, "one");
    m.server(&[]);
    assert_eq!(m.names(json!(d1)), ["a.txt"]);
    assert_eq!(m.queue(), Vec::<String>::new());

    m.gives_way(f1, "one");
    m.creates(d1, "a.txt", "mine");
    m.server(&[]);
    let names = m.names(json!(d1));
    assert_eq!((names.len(), &*names[1]), (2, "a.txt"), "{names:?}");
    assert!(names[0].starts_with("a (conflit"), "{names:?}");
    let n = m.store.node_by_ino(m.ino("f1")).unwrap().unwrap();
    assert_eq!(content_version(&n), version("server"));
    assert_eq!(m.store.conflicts(true).unwrap().len(), 1);

    // Nor is it when it comes in the meantime.
    let mut m = Mac::new();
    m.gives_way(f1, "one");
    m.creates(d1, "a.txt", "mine");
    m.server(&newer());
    assert_eq!(m.names(json!(d1)).len(), 2);
}

/// macOS only names the folder: what it held at that time goes with it, not what came at Twake since then.
#[test]
fn a_folder_deleted_here_goes_with_what_it_held() {
    let mut m = Mac::new();
    m.server(&[
        dir_doc("d2", "1-d", "d1", "Sous", false),
        file_doc("f2", "1-a", "d2", "b.txt", "two", false),
        file_doc("f3", "1-a", ROOT_DIR_ID, "c.txt", "three", false),
    ]);
    let (d1, d2, f1) = (m.ino("d1"), m.ino("d2"), m.ino("f1"));
    let trash = json!({"id": d1, "fields": ["parent"], "parent": "trash", "name": "Docs"});
    let nothing = Vec::<String>::new();

    // Edited just before: the answer to our own upload is nothing new.
    let base = twake_core::util::md5_base64(b"one");
    let p = json!({"id": f1, "fields": ["content"], "parent": d1, "name": "a.txt",
        "path": m.gives("mine"), "base": base});
    m.ok("fp.modify", p);
    m.ok("fp.modify", trash.clone());
    m.server(&[]);
    assert_eq!(m.names(json!("trash")), ["Docs"]);
    assert_eq!(m.queue(), ["upload", "trash"]);
    let ours = file_doc("f1", "2-b", "d1", "a.txt", "mine", false);
    let upload = m.store.pending_upload(f1).unwrap().unwrap();
    m.store.op_done(upload.id).unwrap();
    m.store.adopt_remote(f1, &doc(&ours)).unwrap();
    m.server(&[ours]);
    // Nor is another revision of a file with the same content.
    m.server(&[file_doc("f2", "2-b", "d2", "b.txt", "two", false)]);
    assert_eq!(m.names(json!("trash")), ["Docs"]);
    assert_eq!(m.names(json!(d2)), ["b.txt"], "with what it holds");
    assert_eq!(m.queue(), ["trash"]);

    // A new item, one moved there, a new version, however deep: the folder comes back.
    for news in [
        file_doc("f4", "1-a", "d2", "neuf.txt", "new", false),
        file_doc("f3", "2-b", "d2", "c.txt", "three", false),
        file_doc("f2", "3-c", "d2", "b.txt", "deux", false),
    ] {
        m.ok("fp.modify", trash.clone());
        assert_eq!(m.names(json!("trash")), ["Docs"]);
        m.server(std::slice::from_ref(&news));
        assert_eq!(m.names(json!("trash")), nothing, "{news}");
        assert_eq!(m.names(json!(d1)), ["Sous", "a.txt"]);
        assert_eq!(m.queue(), nothing);
    }
    // Deleted again, once that was seen.
    m.ok("fp.delete", json!({"id": d1, "recursive": true}));
    m.server(&[]);
    assert_eq!(m.queue(), ["trash"]);
    assert_eq!(m.names(json!(1)), ["Drives partagés"]);
}

#[test]
fn a_file_never_sent_leaves_no_trace_unless_it_is_being_sent() {
    let mut m = Mac::new();
    let p = json!({"parent": 1, "name": "n.txt", "path": m.gives("n")});
    let ino = m.ok("fp.create", p)["item"]["id"].as_u64().unwrap();
    m.ok("fp.delete", json!({"id": ino}));
    assert_eq!(m.queue(), Vec::<String>::new());
    assert_eq!(m.pending_files(), 0);

    let p = json!({"parent": 1, "name": "n.txt", "path": m.gives("n")});
    let ino = m.ok("fp.create", p)["item"]["id"].as_u64().unwrap();
    m.shared.inflight.lock().unwrap().insert(ino);
    m.ok("fp.delete", json!({"id": ino}));
    assert_eq!(m.queue(), ["upload", "trash"], "deleted there too");

    // In the Mac's trash: in the Twake trash too, content included.
    let p = json!({"parent": 1, "name": "o.txt", "path": m.gives("o")});
    let ino = m.ok("fp.create", p)["item"]["id"].as_u64().unwrap();
    let p = json!({"id": ino, "fields": ["parent"], "parent": "trash", "name": "o.txt"});
    m.ok("fp.modify", p);
    assert_eq!(m.names(json!("trash")), ["o.txt"]);
    assert_eq!(m.fetched(ino), "o");
}

/// « Supprimer immédiatement » only names the folder. Twake does not have it: its content is not covered by one
/// deletion there.
#[test]
fn a_folder_never_sent_goes_with_what_it_holds() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let new = |m: &mut Mac, p: Value| m.ok("fp.create", p)["item"]["id"].as_u64().unwrap();
    let a = new(&mut m, json!({"parent": 1, "name": "A", "dir": true}));
    let b = new(&mut m, json!({"parent": a, "name": "B", "dir": true}));
    for (parent, name) in [(b, "n.txt"), (a, "t.txt")] {
        let p = json!({"parent": parent, "name": name, "path": m.gives(name)});
        new(&mut m, p);
    }
    let v = m.ok("fp.children", json!({"id": a}));
    let t = v["items"][1]["id"].as_u64().unwrap();
    // Twake has this one, and that one is in the Mac's trash on its own.
    let p = json!({"id": f1, "fields": ["parent"], "parent": b, "name": "a.txt"});
    m.ok("fp.modify", p);
    let p = json!({"id": t, "fields": ["parent"], "parent": "trash", "name": "t.txt"});
    m.ok("fp.modify", p);
    m.ok("fp.delete", json!({"id": a, "recursive": true}));

    assert_eq!(m.names(json!(1)), ["Docs", "Drives partagés"]);
    assert_eq!(m.names(json!(d1)), Vec::<String>::new());
    assert_eq!(m.names(json!("trash")), ["t.txt"]);
    let ops = m.store.ops(true).unwrap();
    let mut ops: Vec<(u64, &str)> = ops.iter().map(|o| (o.ino, &*o.kind)).collect();
    ops.sort();
    assert_eq!(ops, [(f1, "trash"), (t, "trash"), (t, "upload")]);
    assert_eq!(m.pending_files(), 1);
    // Neither is left in a folder that no longer exists.
    let parent = |m: &Mac, ino| m.store.node_by_ino(ino).unwrap().unwrap().parent_id;
    assert_eq!(parent(&m, t).as_deref(), Some(ROOT_DIR_ID));
    assert_eq!(parent(&m, f1).as_deref(), Some("d1"));
}

/// The clone of a file keeps its date: an old file handed over just now is not an abandoned one.
#[test]
fn abandoned_exchange_files_are_removed() {
    let m = Mac::new();
    let file = File::open(m.gives("old")).unwrap();
    file.set_modified(std::time::UNIX_EPOCH).unwrap();
    m.fs.tidy(ABANDONED);
    assert_eq!(m.exchange_files(), 1);
    m.fs.tidy(Duration::ZERO);
    assert_eq!(m.exchange_files(), 0);
}

#[test]
fn frees_the_least_recently_opened_first() {
    let mut m = Mac::new();
    let text = "x".repeat(400);
    m.server(&[
        file_doc("f1", "2-a", "d1", "a.txt", &text, false),
        file_doc("f2", "1-a", "d1", "b.txt", &text, false),
        file_doc("f3", "1-a", "d1", "c.txt", &text, false),
    ]);
    let (f1, f2, f3) = (m.ino("f1"), m.ino("f2"), m.ino("f3"));
    let now = now_s();
    let opened = |m: &mut Mac, ino: u64, at: f64| {
        m.ok(
            "fp.modify",
            json!({"id": ino, "fields": ["attrs"], "used": at}),
        );
    };
    opened(&mut m, f1, now - 10.0);
    opened(&mut m, f2, now - 500.0);
    opened(&mut m, f3, now - 90000.0);
    let items = json!([f1, f2, f3, m.ino("d1"), 12345]);
    let set = |m: &Mac, v: Value| Settings::update(&m.store, &v).unwrap();
    let evict = |m: &mut Mac| m.ok("fp.evictable", json!({"items": items}))["evict"].clone();
    set(&m, json!({"cache_limit_bytes": 5000, "min_free_bytes": 0}));
    assert_eq!(evict(&mut m), json!([]));
    set(&m, json!({"cache_limit_bytes": 500}));
    assert_eq!(evict(&mut m), json!([f3, f2]));
    opened(&mut m, f3, now);
    assert_eq!(evict(&mut m), json!([f2, f1]));
    // Neither what is kept offline (outside the limit), nor what was not sent.
    m.store.set_pinned(f2, true).unwrap();
    let new = "y".repeat(400);
    let p = json!({"id": f1, "fields": ["content"], "path": m.gives(&new)});
    m.ok("fp.modify", p);
    assert_eq!(evict(&mut m), json!([f3]));
    m.store.set_pinned(f2, false).unwrap();
    // Not opened for more than a day.
    opened(&mut m, f2, now - 90000.0);
    set(
        &m,
        json!({"cache_limit_bytes": 5000, "evict_after_days": 1}),
    );
    assert_eq!(evict(&mut m), json!([f2]));
}

#[test]
fn a_content_that_has_just_come_is_not_the_first_freed() {
    let mut m = Mac::new();
    m.server(&[file_doc("f2", "1-a", "d1", "empty.txt", "", false)]);
    let (f1, f2) = (m.ino("f1"), m.ino("f2"));
    let p = json!({"id": f1, "fields": ["attrs"], "used": now_s() - 60.0});
    m.ok("fp.modify", p);
    // Read by a program: the system does not say that the file was opened.
    let to = m.ok("fp.fetch", json!({"id": f2}))["path"].clone();
    std::fs::remove_file(to.as_str().unwrap()).unwrap();
    assert_eq!(m.store.cache_usage().unwrap(), (0, 1), "listed at once");
    let limits = json!({"cache_limit_bytes": 2, "min_free_bytes": 0});
    Settings::update(&m.store, &limits).unwrap();
    let p = json!({"items": [f2, f1]});
    assert_eq!(m.ok("fp.evictable", p)["evict"], json!([f1]));
    let item = m.ok("fp.item", json!({"id": f2}));
    assert_eq!(item["item"]["used"], Value::Null, "not opened by the user");
}

#[test]
fn a_content_without_the_server() {
    let mut m = Mac::new();
    let f1 = m.ino("f1");
    assert_eq!(
        m.code("fp.fetch", json!({"id": f1})),
        code::SERVER_UNREACHABLE
    );
    assert_eq!(m.exchange_files(), 0);
    let d1 = m.ino("d1");
    assert_eq!(m.code("fp.fetch", json!({"id": d1})), code::NO_SUCH_ITEM);
}

/// A Twake server that answers one request.
fn twake(answer: impl FnOnce(TcpStream) + Send + 'static) -> Arc<Client> {
    twake_server(|listener| {
        let (mut s, _) = listener.accept().unwrap();
        let _ = s.read(&mut [0; 4096]);
        answer(s);
    })
}

fn twake_server(run: impl FnOnce(TcpListener) + Send + 'static) -> Arc<Client> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let instance = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || run(listener));
    let access_token = "t".into();
    let c = Credentials {
        instance,
        access_token,
    };
    Arc::new(Client::new(&c).unwrap())
}

#[test]
fn a_download_given_up() {
    let endless = twake(|mut s| {
        let mut sent = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000000000\r\n\r\n");
        while sent.is_ok() {
            sent = s.write_all(&[b'x'; 1000]);
            std::thread::sleep(Duration::from_millis(1));
        }
    });
    let mut m = Mac::with(Some(endless));
    let p = json!({"id": m.ino("f1")});
    let done =
        m.fs.call(&mut m.store, &m.shared, "fp.fetch", &p, &mut |_| false);
    assert_eq!(done.unwrap_err().code, code::CANCELLED);
    assert_eq!(m.exchange_files(), 0);
}

/// « Garder la mienne » once the conflict copy was sent: the service needs its content, and the system has the only one.
#[test]
fn a_conflict_settled_leaves_nothing_in_the_content_cache() {
    fn files(dir: &Path) -> usize {
        let all = std::fs::read_dir(dir).unwrap().map(|f| f.unwrap().path());
        all.map(|f| if f.is_dir() { files(&f) } else { 1 }).sum()
    }
    let mut m = Mac::with(Some(twake(|mut s| {
        let answer = b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nmine";
        s.write_all(answer).unwrap();
    })));
    let copy = "a (conflit).txt";
    m.server(&[file_doc("f2", "1-a", "d1", copy, "mine", false)]);
    let (f1, f2) = (m.ino("f1"), m.ino("f2"));
    m.ok("fp.evictable", json!({"items": [f1, f2]}));
    let id = m
        .store
        .add_conflict("both_modified", f1, f2, "a.txt", copy)
        .unwrap();
    m.api("conflicts.resolve", json!({"id": id, "choice": "mine"}));
    assert_eq!(files(&m.dir.join("cache")), 0);
    assert_eq!(m.fetched(f1), "mine");
}

/// The conflict copy is a new item for the system, which would leave it at Twake: the user would no longer have their own
/// version on this computer. Both files are kept here, until the conflict is settled.
#[test]
fn both_files_of_a_conflict_stay_on_this_computer() {
    let mut m = Mac::new();
    let copy = "a (conflit).txt";
    m.server(&[file_doc("f2", "1-a", "d1", copy, "mine", false)]);
    let (f1, f2) = (m.ino("f1"), m.ino("f2"));
    let id = m
        .store
        .add_conflict("content", f1, f2, "a.txt", copy)
        .unwrap();
    let limits = json!({"cache_limit_bytes": 1, "min_free_bytes": 0});
    Settings::update(&m.store, &limits).unwrap();
    let kept = |m: &mut Mac| {
        [f1, f2].map(|id| m.ok("fp.item", json!({"id": id}))["item"]["pinned"] == true)
    };
    let evict = |m: &mut Mac| {
        m.ok("fp.evictable", json!({"items": [f1, f2]}))["evict"]
            .as_array()
            .unwrap()
            .len()
    };
    assert_eq!((kept(&mut m), evict(&mut m)), ([true, true], 0));

    let from = m.ok("fp.anchor", json!({}))["anchor"].clone();
    m.api(
        "conflicts.resolve",
        json!({"id": id, "choice": "keep_both"}),
    );
    m.fs.changed(&m.store, &[]);
    assert_eq!((kept(&mut m), evict(&mut m)), ([false, false], 2));
    let told = m.ok("fp.changes", json!({"anchor": from}))["items"].clone();
    let told = told.as_array().unwrap().iter().map(|i| &i["id"]);
    assert!(
        told.eq([f1, f2]),
        "the system hears that it may free them again"
    );
}

/// macOS takes up to a minute to download a new file that it has to keep: the user may settle the conflict before.
#[test]
fn the_copy_of_a_conflict_settled_at_once_still_comes() {
    let mut m = Mac::with(Some(twake(|mut s| {
        let answer = b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nmine";
        s.write_all(answer).unwrap();
    })));
    let (copy, thrown) = ("a (conflit).txt", "a (conflit 2).txt");
    m.server(&[
        file_doc("f2", "1-a", "d1", copy, "mine", false),
        file_doc("f3", "1-a", "d1", thrown, "mine too", false),
    ]);
    let (f1, f2, f3) = (m.ino("f1"), m.ino("f2"), m.ino("f3"));
    for (ino, name, choice) in [(f2, copy, "keep_both"), (f3, thrown, "server")] {
        let id = m
            .store
            .add_conflict("content", f1, ino, "a.txt", name)
            .unwrap();
        m.api("conflicts.resolve", json!({"id": id, "choice": choice}));
    }
    let kept = |m: &mut Mac, id| m.ok("fp.item", json!({"id": id}))["item"]["pinned"] == true;
    assert_eq!([f1, f2, f3].map(|f| kept(&mut m, f)), [false, true, false]);

    let given = m.ok("fp.fetch", json!({"id": f2}));
    std::fs::remove_file(given["path"].as_str().unwrap()).unwrap();
    assert_eq!(given["item"]["pinned"], false, "it came: free to go");
    m.store.replica_freed(&[f2]).unwrap();
    assert!(!kept(&mut m, f2), "it came once: not fetched over and over");
}

#[test]
fn only_files_of_the_exchange_folder() {
    let mut m = Mac::new();
    let mine = m.dir.join("twake.db");
    let p = json!({"parent": 1, "name": "x", "path": mine.to_string_lossy()});
    assert_eq!(m.code("fp.create", p), -32602);
    assert!(mine.exists());
}

#[test]
fn watchers_hear_about_changes() {
    let mut m = Mac::new();
    let (tx, rx) = std::sync::mpsc::channel();
    let (fs, shared) = (m.fs.clone(), m.shared.clone());
    let t = std::thread::spawn(move || {
        let mut store = Store::open(&shared.db_path).unwrap();
        let mut left = 4;
        fs.call(&mut store, &shared, "fp.watch", &json!({}), &mut |v| {
            tx.send(v).unwrap();
            left -= 1;
            left > 0
        })
        .unwrap();
    });
    let wait = Duration::from_secs(5);
    let first = rx.recv_timeout(wait).unwrap();
    m.server(&[file_doc("f2", "1-a", "d1", "b.txt", "two", false)]);
    let second = rx.recv_timeout(wait).unwrap();
    assert_ne!(first["anchor"], second["anchor"]);
    assert_eq!(second["online"], true);
    // Another limit in the Preferences: there may be contents to free.
    Settings::update(&m.store, &json!({"cache_limit_bytes": 500})).unwrap();
    m.fs.changed(&m.store, &[]);
    let third = rx.recv_timeout(wait).unwrap();
    assert_eq!(second["anchor"], third["anchor"]);
    assert_ne!(second["limits"], third["limits"]);
    // The service was updated, and tells more of an item: macOS reads again what is in the folders it holds.
    m.store.meta_set("replica_format", "1").unwrap();
    let held = json!({"items": [m.ino("d1")]});
    m.ok("fp.evictable", held);
    let fourth = rx.recv_timeout(wait).unwrap();
    assert_ne!(third["anchor"], fourth["anchor"]);
    t.join().unwrap();
}

/// Our own changes may take long to send (a big file, a thousand small ones): what changed at Twake shows meanwhile.
#[test]
fn what_changed_at_twake_shows_before_ours_is_sent() {
    let (tx, sending) = std::sync::mpsc::channel();
    let mut m = Mac::with(Some(twake_server(move |listener| {
        for s in listener.incoming() {
            let mut s = s.unwrap();
            let mut asked = [0; 4096];
            let n = s.read(&mut asked).unwrap();
            let asked = String::from_utf8_lossy(&asked[..n]);
            if asked.starts_with("POST") {
                tx.send(s).unwrap(); // no answer yet
                continue;
            }
            let (status, body) = if asked.starts_with("GET /files/_changes") {
                let new = file_doc("f2", "1-a", "d1", "b.txt", "two", false);
                (200, json!({"last_seq": "2", "results": [new]}))
            } else if asked.contains("/_changes") {
                (200, json!({"last_seq": "1"}))
            } else if asked.starts_with("GET /sharings/drives/s1/r1") {
                let root = json!({"type": "directory", "name": "Équipe"});
                (200, json!({"data": {"id": "r1", "attributes": root}}))
            } else {
                (404, json!({}))
            };
            let (body, close) = (body.to_string(), "Connection: close");
            let length = body.len();
            write!(
                s,
                "HTTP/1.1 {status} X\r\nContent-Length: {length}\r\n{close}\r\n\r\n{body}"
            )
            .unwrap();
        }
    })));
    m.ok(
        "fp.create",
        json!({"template": "t", "parent": 1, "name": "Ici", "dir": true}),
    );
    m.fs.changed(&m.store, &[]);
    let before = m.ok("fp.anchor", json!({}))["anchor"].clone();
    let engine = twake_service::engine::Engine {
        shared: m.shared.clone(),
        status_path: m.dir.join("status.json"),
        poll: Duration::from_secs(60),
        push: true,
        parallel: 1,
        drives_down: Default::default(),
    };
    let (stop, wakes) = std::sync::mpsc::channel();
    let running = std::thread::spawn(move || engine.run(wakes));

    let sent = sending.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_ne!(
        m.fs.news.lock().unwrap().anchor,
        before,
        "watchers were told"
    );
    let told = m.ok("fp.changes", json!({"anchor": before}));
    assert_eq!(told["items"][0]["name"], "b.txt", "{told}");
    drop((sent, stop));
    running.join().unwrap();
}

/// macOS chooses where the folder is, and the user allows it in the Settings: only the supervisor knows.
#[test]
fn tells_the_application_where_the_folder_is() {
    let mut m = Mac::new();
    m.server(&[
        file_doc("f2", "1-a", "d1", "A.txt", "two", false),
        dir_doc("d2", "1-d", "d1", "a:b", false),
        file_doc("f3", "1-a", "d2", "c.txt", "three", false),
    ]);
    assert_eq!(m.api("status", json!({}))["folder"], Value::Null);
    let place = |m: &Mac, id: &str| m.api("item.info", json!({"id": id}))["local_path"].clone();
    assert_eq!(place(&m, "f1"), Value::Null);

    // The application follows the state of the service: it hears about the folder too.
    let mut states = m.states();
    let mut told = |enabled: bool| {
        let mut folders = states.by_ref().map(|s| s["folder"].clone());
        folders.find(|f| f["enabled"] == enabled).unwrap()
    };

    let root = "/Users/u/Library/CloudStorage/TwakeDrive-Pro";
    let folder = json!({"path": root, "enabled": false, "error": null});
    m.ok("fp.folder", folder.clone());
    assert_eq!(told(false), folder);
    assert_eq!(place(&m, "f1"), Value::Null, "nothing to open there yet");
    let folder = json!({"path": root, "enabled": true, "error": null});
    m.ok("fp.folder", folder.clone());
    assert_eq!(told(true), folder);
    let status = m.api("status", json!({}));
    assert_eq!(
        (&status["folder"], &status["pid"]),
        (&folder, &json!(std::process::id()))
    );

    // Under the names of the Finder, both ways.
    for (id, path) in [
        ("f1", "Docs/a.txt"),
        ("f2", "Docs/A (2).txt"),
        ("f3", "Docs/a:b/c.txt"),
    ] {
        let local = format!("{root}/{path}");
        let shown = m.names(json!(m.ino(if id == "f3" { "d2" } else { "d1" })));
        assert!(
            shown.contains(&path.rsplit('/').next().unwrap().to_owned()),
            "{shown:?}"
        );
        assert_eq!(place(&m, id), json!(local));
        assert_eq!(m.api("item.info", json!({"local_path": local}))["id"], id);
    }
    let found = m.api("search.names", json!({"q": "A.txt"}))["items"].clone();
    let paths: Vec<_> = found
        .as_array()
        .unwrap()
        .iter()
        .map(|i| &i["local_path"])
        .collect();
    assert!(
        paths.contains(&&json!(format!("{root}/Docs/A (2).txt"))),
        "{paths:?}"
    );
}

/// The application may not go into the folder: the service has macOS open an item for it. « cat » stands for « open » here:
/// it says the path of a file that is not there, and refuses « -R ».
#[test]
fn opens_an_item_for_the_application() {
    let mut m = Mac::new();
    m.server(&[file_doc("f2", "1-a", "d1", "A.txt", "two", false)]);
    let says = |m: &mut Mac, p: Value| m.call("fp.show", p).unwrap_err().message;
    assert_eq!(says(&mut m, json!({"path": "/"})), "not mounted");

    let root = m.dir.join("TwakeDrive-Pro");
    std::fs::create_dir_all(root.join("Docs")).unwrap();
    std::fs::write(root.join("Docs/a.txt"), "one").unwrap();
    m.ok("fp.folder", json!({"path": root, "enabled": true}));
    let shown = root.join("Docs/A (2).txt");
    for item in [
        json!({"path": "/Docs/A.txt"}),
        json!({"local_path": shown}),
        json!({"id": "f2"}),
    ] {
        let said = says(&mut m, item);
        assert!(said.contains(shown.to_str().unwrap()), "{said}");
    }
    m.ok("fp.show", json!({"path": "/Docs/a.txt"}));
    let said = says(&mut m, json!({"path": "/Docs/a.txt", "reveal": true}));
    assert!(said.contains("option"), "{said}");
    let elsewhere = json!({"local_path": "/etc/hosts"});
    assert_eq!(m.code("fp.show", elsewhere), code::NO_SUCH_ITEM);

    // A big application starts: the answer does not wait for it.
    let slow = Opener {
        program: "/bin/sleep".into(),
        patience: Duration::from_millis(50),
    };
    let t = Instant::now();
    assert_eq!(slow.open(Path::new("2"), false), Ok(()));
    assert!(t.elapsed() < Duration::from_secs(2));
}

/// « Toujours conserver sur cet appareil » and « Libérer de l'espace », in the menu of the Finder. The system reads the item
/// again after each: its entries and its badge follow.
#[test]
fn keeps_an_item_on_this_mac_and_frees_it() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let mut from = m.ok("fp.anchor", json!({}))["anchor"].clone();
    let mut told = |m: &mut Mac| {
        m.fs.changed(&m.store, &[]);
        let news = m.ok("fp.changes", json!({"anchor": from}));
        from = news["anchor"].clone();
        let items = news["items"].as_array().unwrap().iter();
        items
            .map(|i| (i["id"].clone(), i["kept"] == true, i["pinned"] == true))
            .collect::<Vec<_>>()
    };
    let act = |action: &str, id: u64| json!({"id": id, "action": action});
    m.ok("fp.act", act("keep", f1));
    assert_eq!(told(&mut m), [(json!(f1), true, true)]);
    m.ok("fp.act", act("free", f1));
    assert_eq!(told(&mut m), [(json!(f1), false, false)]);

    // macOS applies it to what the folder holds: a file in it cannot be freed on its own, and stays as it is.
    m.ok("fp.act", act("keep", f1));
    m.ok("fp.act", act("keep", d1));
    assert_eq!(told(&mut m).len(), 2);
    assert_eq!(m.code("fp.act", act("free", f1)), code::KEPT_BY_FOLDER);
    assert_eq!(told(&mut m), []);
    m.ok("fp.act", act("free", d1));
    assert_eq!(told(&mut m), [(json!(d1), false, false)]);
    m.ok("fp.act", act("free", f1));

    assert_eq!(m.code("fp.act", act("keep", 999)), code::NO_SUCH_ITEM);
    assert_eq!(m.code("fp.act", act("eat", f1)), -32602);
}

/// The other entries need a window: the application is given an address. « ls » stands for « open » here: it takes « -a » too,
/// and says what is not there.
#[test]
fn has_the_application_show_an_item() {
    let mut m = Mac::new();
    let copy = "a (conflit).txt";
    m.server(&[file_doc("f2", "1-a", "d1", copy, "mine", false)]);
    let (d1, f1, f2) = (m.ino("d1"), m.ino("f1"), m.ino("f2"));
    let says = |m: &mut Mac, action: &str, id: u64| {
        let asked = json!({"id": id, "action": action});
        m.call("fp.act", asked).unwrap_err().message
    };
    let alone = "no application around the service";
    assert_eq!(says(&mut m, "open", f1), alone);

    let around = |app: &str| {
        let program = "Contents/Helpers/Twake Drive.app/Contents/MacOS/twake-vfs-macos";
        let data = Path::new("/c/accounts/alice.twake.app/data");
        Application::around(&Path::new(app).join(program), data)
    };
    assert!(around("/usr/local/lib").is_none());
    let own = Store::open(&m.dir.join("twake.db")).unwrap();
    let mut fs = MacFs::new(own, m.dir.join("pending"), m.dir.join("exchange")).unwrap();
    fs.opener.program = "/bin/ls".into();
    fs.application = around("/nowhere/Twake Desktop NG.app");
    m.fs = Arc::new(fs);

    let conflict = m.store.add_conflict("content", f1, f2, "a.txt", copy);
    let conflict = format!("&conflict={}", conflict.unwrap());
    let (r1, g2) = (m.ino("r1"), m.ino("g2"));
    for (action, ino, about) in [
        ("open", f1, "&id=f1&type=file&dir=d1&drive="),
        (
            "share",
            d1,
            "&id=d1&type=directory&dir=io.cozy.files.root-dir&drive=",
        ),
        ("open", g2, "&id=g2&type=file&dir=r2&drive=s2"),
        ("open", r1, "&id=r1&type=directory&dir=&drive=s1"),
        ("solve", f1, &conflict),
        ("solve", f2, &conflict),
        ("solve", d1, ""),
    ] {
        let said = says(&mut m, action, ino);
        assert!(said.contains("/nowhere/Twake Desktop NG.app"), "{said}");
        let address = format!("twake-desktop-ng:{action}?account=alice.twake.app{about}");
        let mut words = said.split_whitespace();
        let given = words.any(|w| w.trim_matches(['\'', ':']) == address);
        assert!(given, "{address}: {said}");
    }
}

/// The Finder only offers to open or to share what Twake has.
#[test]
fn tells_whether_twake_has_the_item() {
    let mut m = Mac::new();
    let new = json!({"template": "t", "parent": m.ino("d1"), "name": "Neuf", "dir": true});
    let new = m.ok("fp.create", new)["item"].clone();
    assert_eq!(
        (&new["known"], &new["state"]),
        (&json!(false), &json!("pending"))
    );
    for (id, known) in [("f1", true), ("r1", true), (SHARED_DRIVES_DIR_ID, false)] {
        let item = m.ino(id);
        let item = m.ok("fp.item", json!({"id": item}))["item"].clone();
        let said = (&item["known"], &item["state"]);
        assert_eq!(said, (&json!(known), &Value::Null), "{id}");
    }
}

/// macOS keeps the contents. The application shows which ones are there all the same.
#[test]
fn tells_the_application_what_is_on_this_mac() {
    let mut m = Mac::new();
    m.server(&[file_doc("f2", "1-a", "d1", "b.txt", "two", false)]);
    let (d1, f1, f2) = (m.ino("d1"), m.ino("f1"), m.ino("f2"));
    let here = |m: &Mac| -> Vec<String> {
        let list = m.api("tree.list", json!({"path": "/Docs", "files": true}));
        let list = list.as_array().unwrap().iter();
        list.filter(|i| i["offline_state"] == "up_to_date")
            .map(|i| i["name"].as_str().unwrap().to_owned())
            .collect()
    };
    let none: [&str; 0] = [];
    assert_eq!(here(&m), none);
    m.ok("fp.evictable", json!({"items": [d1, f1, 999]}));
    assert_eq!(here(&m), ["a.txt"]);
    assert_eq!(m.store.cache_usage().unwrap(), (3, 1));
    let state = |m: &Mac, id: &str| m.api("item.info", json!({"id": id}))["state"].clone();
    assert_eq!(
        (state(&m, "f1"), state(&m, "f2")),
        (json!("cached"), json!("online"))
    );
    let list = m.api("cache.list", json!({}));
    assert_eq!(
        (&list[0]["path"], &list[1]),
        (&json!("/Docs/a.txt"), &Value::Null)
    );

    // Changed at Twake: the system reads it again by itself.
    m.server(&[file_doc("f1", "2-b", "d1", "a.txt", "one more", false)]);
    assert_eq!(here(&m), ["a.txt"]);
    assert_eq!(m.store.cache_usage().unwrap(), (8, 1));
    // Changed here, then sent.
    let p = json!({"id": f2, "fields": ["content"], "path": m.gives("deux")});
    m.ok("fp.modify", p);
    assert_eq!(here(&m), ["a.txt", "b.txt"]);
    m.sent(f2);
    let sent = file_doc("f2", "2-b", "d1", "b.txt", "deux", false);
    m.store.adopt_remote(f2, &doc(&sent)).unwrap();
    m.server(&[sent]);
    assert_eq!(here(&m), ["a.txt", "b.txt"]);
    // The system has just listed its files, without the one that was arriving meanwhile.
    m.ok("fp.evictable", json!({"items": [f1]}));
    assert_eq!(here(&m), ["a.txt", "b.txt"]);
    // Freed by the system, on its own.
    m.store.replica_downloaded(&[f1], now_s() + 1.0).unwrap();
    assert_eq!(here(&m), ["a.txt"]);
    m.server(&[file_doc("f2", "3-c", "d1", "b.txt", "trois", false)]);
    assert_eq!(
        here(&m),
        ["a.txt"],
        "another version does not bring it back"
    );
}

/// The full-text index reads a file where macOS put it, and only the content that the database knows.
#[test]
fn what_the_index_reads() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let index = FolderContents::new(Store::open(&m.shared.db_path).unwrap(), m.shared.clone());
    let read = |m: &Mac| -> HashMap<String, Option<PathBuf>> {
        let all = index.candidates(&m.store).unwrap();
        all.iter()
            .map(|lc| (lc.name.clone(), index.locate(lc)))
            .collect()
    };
    m.ok("fp.evictable", json!({"items": [f1]}));
    assert_eq!(read(&m).len(), 0, "the user has not allowed the folder yet");

    let ask = json!({"template": "t", "parent": d1, "name": "b.txt", "path": m.gives("new")});
    m.ok("fp.create", ask);
    let queued = read(&m)["b.txt"].clone().unwrap(); // not sent yet
    assert_eq!(std::fs::read_to_string(queued).unwrap(), "new");

    let root = m.dir.join("TwakeDrive-Pro");
    std::fs::create_dir_all(root.join("Docs")).unwrap();
    m.ok("fp.folder", json!({"path": root, "enabled": true}));
    assert_eq!(read(&m)["a.txt"], None, "macOS has not put it there yet");
    let at = root.join("Docs/a.txt");
    std::fs::write(&at, "two").unwrap();
    assert_eq!(read(&m)["a.txt"], None, "another version");
    std::fs::write(&at, "one").unwrap();
    assert_eq!(read(&m)["a.txt"], Some(at));
}

/// macOS downloads and frees by itself, nothing happens in the engine: the application is told what it takes on the disk.
#[test]
fn tells_the_application_the_space_used() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    let mut states = m.states();
    let mut told = |figures: [u64; 6]| {
        let names = [
            "cache_bytes",
            "cache_files",
            "pinned_bytes",
            "pinned_total_bytes",
            "pinned_files",
            "pinned_roots",
        ];
        let mut states = states.by_ref().map(|s| names.map(|n| s[n].as_u64()));
        states.find(|s| *s == figures.map(Some)).unwrap()
    };
    told([0, 0, 0, 0, 0, 0]);
    m.api("pin", json!({"path": "/Docs"}));
    told([0, 0, 0, 3, 1, 1]); // still to download
    m.ok("fp.evictable", json!({"items": [d1, f1]}));
    told([3, 1, 3, 3, 1, 1]);
    m.api("unpin", json!({"path": "/Docs"}));
    told([3, 1, 0, 0, 0, 0]);
}

/// The server has nothing new, or a cycle ends before anyone looks: the application still says when it was, and what it holds.
#[test]
fn tells_the_application_of_each_synchronization() {
    let m = Mac::new();
    let mut states = m.states();
    for (at, items) in [(1, 2), (2, 2), (2, 3)] {
        *m.shared.status.lock().unwrap() =
            json!({"state": "up_to_date", "last_sync_at": at, "items": items});
        states
            .by_ref()
            .find(|s| s["last_sync_at"] == at && s["items"] == items)
            .unwrap();
    }
}

/// « Toujours disponible hors ligne » on a folder: macOS applies it to what the folder holds, now or later.
#[test]
fn kept_offline_with_its_folder() {
    let mut m = Mac::new();
    let (d1, f1) = (m.ino("d1"), m.ino("f1"));
    m.api("pin", json!({"path": "/Docs"}));
    let pinned =
        |m: &mut Mac, id: u64| m.ok("fp.item", json!({"id": id}))["item"]["pinned"].clone();
    assert_eq!(pinned(&mut m, d1), true);
    assert_eq!(
        pinned(&mut m, f1),
        false,
        "comes with the folder: only the folder changes when it ends"
    );
    let docs = |m: &Mac| m.api("tree.list", json!({"path": "/"}))[0].clone();
    assert_eq!(docs(&m)["offline_state"], "downloading");
    m.ok("fp.evictable", json!({"items": [d1, f1]}));
    assert_eq!(docs(&m)["offline_state"], "up_to_date");
}

/// « Libérer de l'espace » in the application: macOS does it.
#[test]
fn frees_what_the_application_asks() {
    let mut m = Mac::new();
    m.server(&[file_doc("f2", "1-a", "d1", "b.txt", "two", false)]);
    let (f1, f2) = (m.ino("f1"), m.ino("f2"));
    let items = json!({"items": [f1, f2]});
    let evict = |m: &mut Mac| m.ok("fp.evictable", items.clone())["evict"].clone();
    assert_eq!(evict(&mut m), json!([]));
    let limits = |m: &Mac| m.fs.news.lock().unwrap().told(true)["limits"].clone();
    let before = limits(&m);
    // The limits are for the supervisor to apply, not for a cache that is not there.
    m.api(
        "settings.set",
        json!({"cache_limit_bytes": 0, "min_free_bytes": 0}),
    );
    assert_eq!(m.store.cache_usage().unwrap().1, 2);
    m.api("settings.set", json!({"cache_limit_bytes": 5000}));

    let done = m.api("cache.evict", json!({"path": "/Docs/a.txt"}));
    assert_eq!(done, json!({"evicted_files": 1, "evicted_bytes": 3}));
    assert_ne!(
        limits(&m),
        before,
        "the supervisor asks again when it changes"
    );
    assert_eq!(evict(&mut m), json!([f1]));
    assert_eq!(m.store.cache_usage().unwrap().1, 1);
    assert_eq!(
        evict(&mut m),
        json!([]),
        "asked once: macOS may refuse, for an open file"
    );
    assert_eq!(m.store.cache_usage().unwrap().1, 2);
    // Everything, but what is kept offline, and what Twake does not have yet.
    m.api("pin", json!({"path": "/Docs/a.txt"}));
    let p = json!({"parent": 1, "name": "n.txt", "path": m.gives("n")});
    let new = m.ok("fp.create", p)["item"]["id"].clone();
    m.api("cache.evict", json!({"all": true}));
    let all = m.ok("fp.evictable", json!({"items": [f1, f2, new]}));
    assert_eq!(all["evict"], json!([f2]));
    assert_eq!(m.store.cache_usage().unwrap(), (3, 1), "f1");
    m.api("unpin", json!({"path": "/Docs/a.txt"}));
    let p = json!({"id": f1, "fields": ["content"], "parent": m.ino("d1"), "name": "a.txt", "path": m.gives("changed"),
        "base": m.ok("fp.item", json!({"id": f1}))["item"]["content"]});
    m.ok("fp.modify", p);
    m.api("cache.evict", json!({"all": true}));
    let all = m.ok("fp.evictable", json!({"items": [f1]}));
    assert_eq!(all["evict"], json!([]), "not sent yet");
}
