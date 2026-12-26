//! Local full-text index, end to end on a real store and the real extractor child process
//! (`twake-sync extract`): indexing on arrival, rename without re-extraction, change, trash,
//! deletion, a file that breaks its parser, restart (tests catalogue: domain « recherche »).

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use twake_core::model::ChangesPage;
use twake_core::store::{CacheEntry, Store};
use twake_index::indexer::{Config, Contents, Handle};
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
    spawn_with(
        data,
        std::sync::Arc::new(twake_index::indexer::CacheContents),
    )
}

fn spawn_with(data: &Path, contents: std::sync::Arc<dyn Contents>) -> Handle {
    let mut sandbox = Sandbox::current_exe().unwrap();
    sandbox.program = PathBuf::from(env!("CARGO_BIN_EXE_twake-sync"));
    twake_index::indexer::spawn(Config {
        db_path: data.join("twake.db"),
        paths: twake_index::Paths::of(data),
        sandbox,
        contents,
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
    let r = search(store, Some(&h.index), q, &Filters::default(), 20, 120, 0).unwrap();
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
    assert!(err.to_string().contains("open"), "{err}");
    // Timeout: killed (a child that never ends).
    sb.program = PathBuf::from("/bin/sh");
    sb.args = vec!["-c".into(), "exec sleep 30".into(), "sh".into()];
    sb.timeout = Duration::from_millis(500);
    let t = Instant::now();
    let err = sb
        .extract(&p, twake_index::extract::Format::Text)
        .unwrap_err();
    assert!(t.elapsed() < Duration::from_secs(5));
    assert!(err.to_string().contains("timeout"), "{err}");
    let _ = std::fs::remove_dir_all(&d);
}

/// A minimal valid PDF with one page showing `text` (offsets of the cross-reference table
/// computed).
fn pdf_with(text: &str) -> Vec<u8> {
    let stream = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET");
    let objs = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_owned(),
        format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len()),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_owned(),
    ];
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();
    for (i, o) in objs.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{o}\nendobj\n", i + 1).bytes());
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).bytes());
    for o in offsets {
        out.extend(format!("{o:010} 00000 n \n").bytes());
    }
    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objs.len() + 1
        )
        .bytes(),
    );
    out
}

fn docx_with(text: &str) -> Vec<u8> {
    let mut z = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let o = zip::write::SimpleFileOptions::default();
    z.start_file("word/document.xml", o).unwrap();
    use std::io::Write;
    z.write_all(
        format!(
            r#"<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
        )
        .as_bytes(),
    )
    .unwrap();
    z.finish().unwrap().into_inner()
}

/// PDF and Office files are read by the real binary, confined (no network, no file on Linux):
/// the parsers need nothing beyond the content they are handed.
#[test]
fn real_formats_are_extracted_inside_the_confinement() {
    let d = tmp("confined");
    let mut sb = Sandbox::current_exe().unwrap();
    sb.program = PathBuf::from(env!("CARGO_BIN_EXE_twake-sync"));
    let pdf = d.join("rapport.pdf");
    std::fs::write(&pdf, pdf_with("Rapport trimestriel confidentiel")).unwrap();
    let e = sb.extract(&pdf, twake_index::extract::Format::Pdf).unwrap();
    assert!(e.text.contains("trimestriel"), "{e:?}");
    let docx = d.join("note.docx");
    std::fs::write(&docx, docx_with("Compte rendu du comité")).unwrap();
    let e = sb
        .extract(&docx, twake_index::extract::Format::Docx)
        .unwrap();
    assert_eq!(e.text.trim(), "Compte rendu du comité");
    let conf = twake_index::sandbox::confinement();
    assert!(conf.network, "{conf:?}");
    let _ = std::fs::remove_dir_all(&d);
}

/// Measure on the `large` data set (95 000 files, 5 000 folders), read from its local tree:
/// `TDESK_LARGE_TREE=/path/to/infra/datasets/large/tree cargo test --release -p twake-sync
/// --test fulltext bench_large -- --ignored --nocapture`.
#[test]
#[ignore]
fn bench_large_tree() {
    let Ok(tree) = std::env::var("TDESK_LARGE_TREE") else {
        eprintln!("TDESK_LARGE_TREE not set");
        return;
    };
    let data = tmp("bench");
    let mut store = Store::open(&data.join("twake.db")).unwrap();
    let mut rows = vec![
        format!(
            r#"{{"id":"{ROOT}","seq":"1-a","doc":{{"_id":"{ROOT}","_rev":"1-r","type":"directory","path":"/"}}}}"#
        ),
        format!(
            r#"{{"id":"{TRASH}","seq":"2-a","doc":{{"_id":"{TRASH}","_rev":"1-t","type":"directory","name":".cozy_trash","dir_id":"{ROOT}","path":"/.cozy_trash"}}}}"#
        ),
    ];
    let mut cache = Vec::new();
    let mut n = 0u32;
    // Breadth first: parents before children.
    let mut queue = vec![(PathBuf::from(&tree), ROOT.to_owned(), String::new())];
    while let Some((dir, id, path)) = queue.pop() {
        let mut entries: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            n += 1;
            let name = e.file_name().to_string_lossy().into_owned();
            let esc = serde_json::to_string(&name).unwrap();
            let p = format!("{path}/{name}");
            let pesc = serde_json::to_string(&p).unwrap();
            if e.file_type().unwrap().is_dir() {
                let cid = format!("d{n}");
                rows.push(format!(
                    r#"{{"id":"{cid}","seq":"{n}-a","doc":{{"_id":"{cid}","_rev":"1-a","type":"directory","name":{esc},"dir_id":"{id}","path":{pesc}}}}}"#
                ));
                queue.insert(0, (e.path(), cid, p));
            } else {
                let fid = format!("f{n}");
                let size = e.metadata().unwrap().len();
                rows.push(format!(
                    r#"{{"id":"{fid}","seq":"{n}-a","doc":{{"_id":"{fid}","_rev":"1-a","type":"file","name":{esc},"dir_id":"{id}","size":"{size}","md5sum":"m{n}","trashed":false}}}}"#
                ));
                cache.push((fid, format!("m{n}"), e.path(), size));
            }
        }
    }
    for chunk in rows.chunks(5000) {
        apply(&mut store, chunk);
    }
    for (id, md5, path, size) in &cache {
        store
            .cache_put(&CacheEntry {
                id: id.clone(),
                rev: "1".into(),
                md5: md5.clone(),
                size: *size,
                path: path.to_string_lossy().into_owned(),
            })
            .unwrap();
    }
    eprintln!("store: {} rows, {} cached files", rows.len(), cache.len());
    let t = Instant::now();
    let h = spawn(&data);
    let t_wait = Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(500));
        let st = h.status.lock().unwrap().clone();
        if st.queued == 0 && st.current.is_none() && st.documents > 0 {
            break;
        }
        assert!(t_wait.elapsed() < Duration::from_secs(3600));
    }
    let secs = t.elapsed().as_secs_f64();
    let c = h.counts().unwrap();
    let size = twake_index::engine::ContentIndex::size_on_disk(&data.join("index/tantivy"));
    eprintln!(
        "indexed {} (empty {}, failed {}) in {secs:.1} s = {:.0} files/s, {:.1} MB/s of text; text {:.1} MB, index {:.1} MB = {:.0} %",
        c.indexed,
        c.empty,
        c.failed,
        c.indexed as f64 / secs,
        c.text_bytes as f64 / 1e6 / secs,
        c.text_bytes as f64 / 1e6,
        size as f64 / 1e6,
        size as f64 * 100.0 / c.text_bytes.max(1) as f64
    );
    let queries = [
        "budget",
        "réunion",
        "comite pilotage",
        "\"ordre du jour\"",
        "besancon",
        "facture 2026",
        "crème brûlée",
        "rétroplanning",
        "fourn",
        "Ελληνικά",
        "日本語",
        "zzzz",
        "projet v6",
        "échéances trimestre",
        "cafe",
    ];
    let (mut merged, mut content) = (Vec::new(), Vec::new());
    for _ in 0..3 {
        for q in queries {
            let t = Instant::now();
            let r = search(&store, Some(&h.index), q, &Filters::default(), 50, 160, 0).unwrap();
            merged.push(t.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(r);
            let t = Instant::now();
            let r = h.index.search(q, 50, 160).unwrap();
            content.push(t.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(r);
        }
    }
    let pct = |v: &mut Vec<f64>, p: f64| {
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
        v[((v.len() - 1) as f64 * p) as usize]
    };
    eprintln!(
        "queries (50 results, snippets): merged names+content p50 {:.1} ms p95 {:.1} ms; content only p50 {:.1} ms p95 {:.1} ms",
        pct(&mut merged, 0.5),
        pct(&mut merged, 0.95),
        pct(&mut content, 0.5),
        pct(&mut content, 0.95)
    );
    h.stop();
    let _ = std::fs::remove_dir_all(&data);
}

/// The cache's contents, readable only when `here` says so (a Windows placeholder not
/// downloaded yet).
struct Placeholders {
    here: std::sync::atomic::AtomicBool,
    checks: std::sync::atomic::AtomicUsize,
}

impl Contents for Placeholders {
    fn candidates(
        &self,
        store: &Store,
    ) -> twake_index::Result<Vec<twake_core::fulltext::LocalContent>> {
        Ok(store.local_contents()?)
    }
    fn present(&self, _lc: &twake_core::fulltext::LocalContent) -> bool {
        self.checks
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.here.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[test]
fn a_content_not_downloaded_is_skipped_then_indexed_once_it_is() {
    use std::sync::atomic::Ordering::SeqCst;
    let data = tmp("absent");
    let cache = data.join("cache");
    std::fs::create_dir_all(&cache).unwrap();
    let mut store = Store::open(&data.join("twake.db")).unwrap();
    apply(
        &mut store,
        &[
            format!(
                r#"{{"id":"{ROOT}","seq":"1-a","doc":{{"_id":"{ROOT}","_rev":"1-r","type":"directory","path":"/"}}}}"#
            ),
            file("a1", "1-a", ROOT, "fantome.txt", 2, "m-a1", false),
        ],
    );
    put(
        &store,
        &cache,
        "a1",
        "m-a1",
        b"Le contenu du fichier fantome.",
    );
    let ph = std::sync::Arc::new(Placeholders {
        here: false.into(),
        checks: 0.into(),
    });
    let h = spawn_with(&data, ph.clone());
    settle(&h, "first rounds", |h| {
        h.status.lock().unwrap().last_round_at.is_some()
    });
    std::thread::sleep(Duration::from_millis(400));
    // Absent: nothing indexed, nothing recorded, checked once (not at every round).
    assert!(found(&store, &h, "contenu").is_empty());
    let c = h.counts().unwrap();
    assert_eq!(
        c.indexed + c.empty + c.too_big + c.failed,
        0,
        "nothing recorded"
    );
    assert_eq!(ph.checks.load(SeqCst), 1, "checked again before the delay");
    // Downloaded: indexed after `recheck_absent` (a hydration), not before.
    ph.here.store(true, SeqCst);
    h.wake();
    std::thread::sleep(Duration::from_millis(400));
    assert!(found(&store, &h, "contenu").is_empty());
    h.recheck_absent();
    settle(&h, "indexed once downloaded", |h| {
        h.status.lock().unwrap().documents == 1
    });
    assert_eq!(
        found(&store, &h, "contenu"),
        vec![("fantome.txt".into(), true)]
    );
    h.stop();
}

#[test]
fn an_excluded_folder_is_not_indexed_and_leaves_the_index() {
    let data = tmp("exclude");
    let cache = data.join("cache");
    std::fs::create_dir_all(&cache).unwrap();
    let mut store = Store::open(&data.join("twake.db")).unwrap();
    apply(
        &mut store,
        &[
            format!(
                r#"{{"id":"{ROOT}","seq":"1-a","doc":{{"_id":"{ROOT}","_rev":"1-r","type":"directory","path":"/"}}}}"#
            ),
            r#"{"id":"d1","seq":"2-a","doc":{"_id":"d1","_rev":"1-d","type":"directory","name":"Perso","dir_id":"io.cozy.files.root-dir","path":"/Perso"}}"#.into(),
            r#"{"id":"d2","seq":"3-a","doc":{"_id":"d2","_rev":"1-d","type":"directory","name":"Sante","dir_id":"d1","path":"/Perso/Sante"}}"#.into(),
            file("x1", "1-a", "d2", "ordonnance.txt", 4, "m-x1", false),
            file("k1", "1-a", ROOT, "notes.txt", 5, "m-k1", false),
        ],
    );
    put(
        &store,
        &cache,
        "x1",
        "m-x1",
        b"Ordonnance du docteur, traitement confidentiel.",
    );
    put(
        &store,
        &cache,
        "k1",
        "m-k1",
        b"Notes de travail, rien de confidentiel.",
    );
    let h = spawn(&data);
    settle(&h, "both indexed", |h| {
        h.status.lock().unwrap().documents == 2
    });
    // Excluding a parent folder: the file below it leaves the index.
    twake_core::settings::Settings::update(&store, &serde_json::json!({"index_exclude": ["d1"]}))
        .unwrap();
    settle(&h, "excluded file dropped", |h| {
        h.status.lock().unwrap().documents == 1
    });
    assert_eq!(
        found(&store, &h, "confidentiel"),
        vec![("notes.txt".into(), true)]
    );
    // And it comes back once the folder is no longer excluded.
    twake_core::settings::Settings::update(&store, &serde_json::json!({"index_exclude": []}))
        .unwrap();
    settle(&h, "indexed again", |h| {
        h.status.lock().unwrap().documents == 2
    });
    h.stop();
}
