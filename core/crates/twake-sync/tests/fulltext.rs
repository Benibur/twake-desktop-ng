//! Local full-text index, end to end on a real store and the real extractor child process
//! (`twake-sync extract`): indexing on arrival, rename without re-extraction, change, trash,
//! deletion, a file that breaks its parser, restart (tests catalogue: domain « recherche »).

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use twake_core::model::ChangesPage;
use twake_core::store::{CacheEntry, Store};
use twake_index::indexer::{Config, Handle};
use twake_index::sandbox::Sandbox;
use twake_index::search::{Filters, search};

const ROOT: &str = "io.cozy.files.root-dir";
const TRASH: &str = "io.cozy.files.trash-dir";

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("twake-fulltext-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn file(id: &str, rev: &str, dir: &str, name: &str, seq: u32, md5: &str, trashed: bool) -> String {
    format!(
        r#"{{"id":"{id}","seq":"{seq}-a","doc":{{"_id":"{id}","_rev":"{rev}","type":"file","name":"{name}",
        "dir_id":"{dir}","size":"100","md5sum":"{md5}","trashed":{trashed}}}}}"#
    )
}

fn apply(store: &mut Store, rows: &[String]) {
    let json = format!(
        r#"{{"last_seq":"99-a","pending":0,"results":[{}]}}"#,
        rows.join(",")
    );
    let page: ChangesPage = serde_json::from_str(&json).unwrap();
    store.apply_page("personal", &page).unwrap();
}

fn put(store: &Store, cache: &Path, id: &str, md5: &str, content: &[u8]) {
    let p = cache.join(format!("{id}-{md5}"));
    std::fs::write(&p, content).unwrap();
    store
        .cache_put(&CacheEntry {
            id: id.into(),
            rev: "1".into(),
            md5: md5.into(),
            size: content.len() as u64,
            path: p.to_string_lossy().into_owned(),
        })
        .unwrap();
}

fn spawn(data: &Path) -> Handle {
    let mut sandbox = Sandbox::current_exe().unwrap();
    sandbox.program = PathBuf::from(env!("CARGO_BIN_EXE_twake-sync"));
    twake_index::indexer::spawn(Config {
        db_path: data.join("twake.db"),
        paths: twake_index::Paths::of(data),
        sandbox,
        round: Duration::from_millis(100),
        reindex_delay: 0.0,
    })
    .unwrap()
}

/// Waits until the indexer has nothing left to do and `cond` holds.
fn settle(h: &Handle, what: &str, cond: impl Fn(&Handle) -> bool) {
    let t = Instant::now();
    loop {
        h.wake();
        std::thread::sleep(Duration::from_millis(150));
        let idle = {
            let st = h.status.lock().unwrap();
            st.queued == 0 && st.current.is_none() && st.last_round_at.is_some()
        };
        if idle && cond(h) {
            return;
        }
        assert!(
            t.elapsed() < Duration::from_secs(60),
            "timeout waiting for: {what}"
        );
    }
}

fn found(store: &Store, h: &Handle, q: &str) -> Vec<(String, bool)> {
    let r = search(store, Some(&h.index), q, &Filters::default(), 20, 120).unwrap();
    r.items
        .iter()
        .map(|it| {
            let n = store.node_by_ino(it.ino).unwrap().unwrap();
            (n.name, it.snippet.is_some())
        })
        .collect()
}

#[test]
fn indexes_the_contents_on_the_device_and_follows_their_changes() {
    let data = tmp("e2e");
    let cache = data.join("cache");
    std::fs::create_dir_all(&cache).unwrap();
    let mut store = Store::open(&data.join("twake.db")).unwrap();
    apply(
        &mut store,
        &[
            format!(
                r#"{{"id":"{ROOT}","seq":"1-a","doc":{{"_id":"{ROOT}","_rev":"1-r","type":"directory","path":"/"}}}}"#
            ),
            format!(
                r#"{{"id":"{TRASH}","seq":"2-a","doc":{{"_id":"{TRASH}","_rev":"1-t","type":"directory","name":".cozy_trash","dir_id":"{ROOT}","path":"/.cozy_trash"}}}}"#
            ),
            r#"{"id":"d1","seq":"3-a","doc":{"_id":"d1","_rev":"1-d","type":"directory","name":"Factures","dir_id":"io.cozy.files.root-dir","path":"/Factures"}}"#.into(),
            file("t1", "1-a", "d1", "edf-mars.txt", 4, "m-t1", false),
            file("n1", "1-a", ROOT, "notes.md", 5, "m-n1", false),
            file("h1", "1-a", ROOT, "page.html", 6, "m-h1", false),
            file("j1", "1-a", ROOT, "photo.jpg", 7, "m-j1", false),
            file("p1", "1-a", ROOT, "piege.pdf", 8, "m-p1", false),
            file("r1", "1-a", ROOT, "jamais-telecharge.txt", 9, "m-r1", false),
        ],
    );
    put(
        &store,
        &cache,
        "t1",
        "m-t1",
        "Facture d'électricité de mars : 84 €.".as_bytes(),
    );
    put(
        &store,
        &cache,
        "n1",
        "m-n1",
        "# Réunion\n\nLe comité de pilotage valide la synchronisation.".as_bytes(),
    );
    put(
        &store,
        &cache,
        "h1",
        "m-h1",
        b"<html><script>var hidden='zorglub';</script><p>Recette des cr&ecirc;pes</p></html>",
    );
    put(&store, &cache, "j1", "m-j1", b"\xFF\xD8\xFF\xE0 not a text");
    put(
        &store,
        &cache,
        "p1",
        "m-p1",
        b"%PDF-1.7\n1 0 obj << /Pages 2 0 R >> garbage",
    );

    let h = spawn(&data);
    settle(&h, "first indexing", |h| h.counts().unwrap().indexed == 3);
    let c = h.counts().unwrap();
    assert_eq!((c.indexed, c.empty, c.failed), (3, 1, 1), "{c:?}");
    assert!(h.failures(5).unwrap()[0].1.contains("pdf"));

    // Found by content (accents, inflections), with a snippet; never the script of a page.
    assert_eq!(
        found(&store, &h, "electricite"),
        [("edf-mars.txt".to_owned(), true)]
    );
    assert_eq!(found(&store, &h, "crepe"), [("page.html".to_owned(), true)]);
    assert!(found(&store, &h, "zorglub").is_empty());
    // A name match without content (never downloaded) is found by its name only.
    assert_eq!(
        found(&store, &h, "jamais"),
        [("jamais-telecharge.txt".to_owned(), false)]
    );
    // Name and content.
    let both = found(&store, &h, "notes");
    assert_eq!(both, [("notes.md".to_owned(), false)]);

    // Rename and move: no re-extraction (same md5), still found, under its new name.
    let before = twake_index::state::State::open(&data.join("index/state.db"))
        .unwrap()
        .get("t1")
        .unwrap()
        .unwrap();
    apply(
        &mut store,
        &[file(
            "t1",
            "2-a",
            ROOT,
            "electricite-2026.txt",
            20,
            "m-t1",
            false,
        )],
    );
    settle(&h, "rename", |_| true);
    let after = twake_index::state::State::open(&data.join("index/state.db"))
        .unwrap()
        .get("t1")
        .unwrap()
        .unwrap();
    assert_eq!(before.at, after.at, "renamed: not extracted again");
    assert_eq!(
        found(&store, &h, "facture mars"),
        [("electricite-2026.txt".to_owned(), true)]
    );

    // Content change: re-extracted, the old words are gone.
    apply(
        &mut store,
        &[file("n1", "2-a", ROOT, "notes.md", 21, "m-n1b", false)],
    );
    put(
        &store,
        &cache,
        "n1",
        "m-n1b",
        "Liste de courses : farine, œufs.".as_bytes(),
    );
    settle(&h, "content change", |h| {
        h.index
            .search("farine", 5, 80)
            .map(|r| r.len() == 1)
            .unwrap_or(false)
    });
    assert!(found(&store, &h, "pilotage").is_empty());
    assert_eq!(found(&store, &h, "oeufs"), [("notes.md".to_owned(), true)]);

    // Trash: no longer found (filtered); deleted for good: dropped from the index.
    apply(
        &mut store,
        &[file("h1", "2-a", TRASH, "page.html", 22, "m-h1", true)],
    );
    assert!(found(&store, &h, "crepe").is_empty());
    apply(
        &mut store,
        &[r#"{"id":"h1","seq":"23-a","deleted":true,"doc":{"_id":"h1","_rev":"3-a","_deleted":true}}"#.into()],
    );
    settle(&h, "deletion", |h| h.counts().unwrap().indexed == 2);
    assert!(h.index.search("crepe", 5, 80).unwrap().is_empty());

    // Content evicted from the cache: still found (P14), shown as not available offline.
    store.cache_remove("t1").unwrap();
    settle(&h, "eviction", |_| true);
    assert_eq!(
        found(&store, &h, "electricite"),
        [("electricite-2026.txt".to_owned(), true)]
    );

    // Restart: nothing extracted again.
    h.stop();
    std::thread::sleep(Duration::from_millis(300));
    let st = twake_index::state::State::open(&data.join("index/state.db")).unwrap();
    let snapshot = st.all().unwrap();
    let h2 = spawn(&data);
    settle(&h2, "restart", |_| true);
    let st = twake_index::state::State::open(&data.join("index/state.db")).unwrap();
    assert_eq!(st.all().unwrap(), snapshot);
    assert_eq!(
        found(&store, &h2, "farine"),
        [("notes.md".to_owned(), true)]
    );
    h2.stop();
    let _ = std::fs::remove_dir_all(&data);
}

#[test]
fn the_extractor_child_is_bounded_in_time_and_output() {
    let d = tmp("sandbox");
    let p = d.join("big.txt");
    std::fs::write(&p, "mot ".repeat(10_000)).unwrap();
    let mut sb = Sandbox::current_exe().unwrap();
    sb.program = PathBuf::from(env!("CARGO_BIN_EXE_twake-sync"));
    sb.limits.max_text = 1000;
    let e = sb.extract(&p, twake_index::extract::Format::Text).unwrap();
    assert!(e.truncated);
    assert_eq!(e.text.len(), 1000);
    // Missing file: an error message, not a crash.
    let err = sb
        .extract(&d.join("absent.txt"), twake_index::extract::Format::Text)
        .unwrap_err();
    assert!(err.contains("open"), "{err}");
    // Timeout: killed (reading a named pipe nobody writes to blocks forever).
    let fifo = d.join("fifo.txt");
    let c = std::ffi::CString::new(fifo.to_string_lossy().as_bytes()).unwrap();
    // SAFETY: valid NUL-terminated path.
    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
    sb.timeout = Duration::from_millis(500);
    let t = Instant::now();
    let err = sb
        .extract(&fifo, twake_index::extract::Format::Text)
        .unwrap_err();
    assert!(t.elapsed() < Duration::from_secs(5));
    assert!(err.contains("timeout"), "{err}");
    let _ = std::fs::remove_dir_all(&d);
}
