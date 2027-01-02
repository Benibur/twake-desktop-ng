//! Remote → local ingest: reads `/files/_changes` from the stored `last_seq` (0 at first
//! launch, which returns the whole tree page by page) and applies each page to the store.

use crate::api::Client;
use crate::model::ChangesPage;
use crate::store::Store;
use crate::{Error, PERSONAL_FEED, Result, drive_feed, drive_of};
use std::collections::VecDeque;
use std::time::Instant;

/// Changes per page. With 50 ms of RTT, fewer and bigger pages win (2 000: 0.53 s per page
/// over kernel TCP; 10 000: 1.09 s): 5 000 balances round trips and server cost per request.
pub const PAGE_SIZE: u32 = 5000;

/// Shared drives asked for their changes at the same time.
const DRIVES_AT_ONCE: usize = 4;

#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct PullStats {
    pub since: String,
    pub last_seq: String,
    pub pages: u64,
    pub changes: u64,
    pub upserts: u64,
    pub unchanged: u64,
    pub deletes: u64,
    /// Items found by listing folders that entered a shared drive (H1).
    pub listed: u64,
    pub seconds: f64,
    pub http_seconds: f64,
    pub db_seconds: f64,
}

/// Pulls every pending change of the personal drive. Each page is applied in one
/// transaction together with the new feed position, so an interrupted pull resumes
/// from the last applied page.
pub fn pull(client: &Client, store: &mut Store, page_size: u32) -> Result<PullStats> {
    pull_feed(client, store, PERSONAL_FEED, page_size)
}

/// The shared drives of a round. To pull after the personal drive: what left it for a drive is
/// then already in the feed of that drive. They are asked several at a time and applied one by
/// one: otherwise every round, changes or not, lasts one round trip per drive.
pub struct Drives {
    left: VecDeque<String>,
    asked: VecDeque<(String, Option<FirstPage>)>,
}

/// The answer of a feed asked before its turn, and the position it was asked from.
struct FirstPage {
    since: String,
    page: Result<ChangesPage>,
}

impl Drives {
    pub fn to_pull(store: &Store) -> Result<Self> {
        let feeds = store.feeds_to_pull()?;
        Ok(Self {
            left: feeds
                .iter()
                .filter_map(|f| drive_of(f).map(str::to_owned))
                .collect(),
            asked: VecDeque::new(),
        })
    }

    /// Pulls every pending change of the next drive: its sharing id and the outcome.
    pub fn pull_next(
        &mut self,
        client: &Client,
        store: &mut Store,
        page_size: u32,
    ) -> Option<(String, Result<PullStats>)> {
        if self.asked.is_empty() {
            self.ask(client, store, page_size);
        }
        let (drive, first) = self.asked.pop_front()?;
        let feed = drive_feed(&drive);
        let stats = pull_feed_from(client, store, &feed, page_size, first).inspect_err(|e| {
            if matches!(e, Error::NotFound(_) | Error::Http { status: 403, .. }) {
                let _ = store.meta_set(&refused_key(&feed), "1");
            }
        });
        Some((drive, stats))
    }

    fn ask(&mut self, client: &Client, store: &Store, page_size: u32) {
        let n = self.left.len().min(DRIVES_AT_ONCE);
        let drives: Vec<(String, Option<String>)> = self
            .left
            .drain(..n)
            .map(|d| {
                let since = readable_from(store, &drive_feed(&d)).ok().flatten();
                (d, since)
            })
            .collect();
        let pages = crate::util::in_parallel(&drives, |(drive, since)| match since {
            Some(since) => client.changes(Some(drive), since, page_size).map(Some),
            None => Ok(None),
        });
        for ((drive, since), page) in drives.into_iter().zip(pages) {
            let first = since
                .zip(page.transpose())
                .map(|(since, page)| FirstPage { since, page });
            self.asked.push_back((drive, first));
        }
    }
}

/// Set in `meta` while the server refuses the drive of this feed.
fn refused_key(feed: &str) -> String {
    format!("refused:{feed}")
}

/// Where to go on reading the feed of a drive. None when whether the drive opens is to be asked
/// first: it was never read, or it was refused at the last round (its next page, up to 5 000
/// changes, would be asked again at every round for nothing).
fn readable_from(store: &Store, feed: &str) -> Result<Option<String>> {
    let refused = store.meta_get(&refused_key(feed))?;
    let refused = refused.is_some_and(|s| !s.is_empty());
    Ok(store.last_seq(feed)?.filter(|s| s != "0" && !refused))
}

/// Pulls every pending change of one feed (personal drive or `drive:<id>`).
pub fn pull_feed(
    client: &Client,
    store: &mut Store,
    feed: &str,
    page_size: u32,
) -> Result<PullStats> {
    pull_feed_from(client, store, feed, page_size, None)
}

/// Same, from the first page when it is already asked.
fn pull_feed_from(
    client: &Client,
    store: &mut Store,
    feed: &str,
    page_size: u32,
    first: Option<FirstPage>,
) -> Result<PullStats> {
    let t0 = Instant::now();
    let since = store.last_seq(feed)?.unwrap_or_else(|| "0".to_owned());
    let mut stats = PullStats {
        since: since.clone(),
        last_seq: since.clone(),
        ..Default::default()
    };
    let drive = drive_of(feed);
    // A drive shown inside another drive or a shared folder (P50): its content comes with that
    // place (possibly found earlier in this very round).
    if let Some(drive) = drive
        && let Some(enclosure) = store.drive_enclosure(drive)?
    {
        tracing::debug!(feed, enclosure, "nested shared drive: its feed is not read");
        return Ok(stats);
    }
    // Asked from a position that changed since (drive retired, `resync`): to ask again.
    let first = first.filter(|f| f.since == since).map(|f| f.page);
    let read = |store: &mut Store, stats: &mut PullStats, list, first| {
        read_feed(client, store, feed, page_size, list, first, stats)
    };
    if let Some(d) = drive
        && readable_from(store, feed)?.is_none()
    {
        check_opens(client, store, d)?;
        store.meta_set(&refused_key(feed), "")?;
    }
    // First pull of a drive: where its feed stood when it began, kept until it is complete.
    let began = format!("first_pull:{feed}");
    if drive.is_some() && since == "0" {
        store.meta_set(&began, &client.changes(drive, "now", 1)?.last_seq)?;
    }
    match store.meta_get(&began)?.filter(|s| !s.is_empty()) {
        // The feed returns the whole drive, except the files of the folders that entered it
        // meanwhile: what changed since the beginning is read again.
        Some(from) => {
            read(store, &mut stats, List::Nothing, first)?;
            stats.last_seq = from;
            read(store, &mut stats, List::Every, None)?;
            store.meta_set(&began, "")?;
        }
        None => read(store, &mut stats, List::Unknown, first)?,
    }
    stats.seconds = t0.elapsed().as_secs_f64();
    Ok(stats)
}

/// The server can refuse every folder and file of a drive to this member (404) while the feed of
/// the drive still answers: without this check, the drive would show files that never open.
fn check_opens(client: &Client, store: &Store, drive: &str) -> Result<()> {
    if let Some(share) = crate::discover::share_of(store, drive)? {
        client.file_meta(Some(drive), &share.root_id)?;
    }
    Ok(())
}

/// The folders of a page of a drive's feed to list (see [`list_entered_folders`]).
#[derive(Clone, Copy, PartialEq)]
enum List {
    Nothing,
    /// Those the store does not know.
    Unknown,
    Every,
}

/// Reads a feed from `stats.last_seq` to its end, page by page (`first`: already asked).
fn read_feed(
    client: &Client,
    store: &mut Store,
    feed: &str,
    page_size: u32,
    list: List,
    mut first: Option<Result<ChangesPage>>,
    stats: &mut PullStats,
) -> Result<()> {
    let drive = drive_of(feed);
    loop {
        let th = Instant::now();
        let mut page = match first.take() {
            Some(page) => page?,
            None => client.changes(drive, &stats.last_seq, page_size)?,
        };
        if page.results.is_empty() && page.last_seq == stats.last_seq {
            stats.http_seconds += th.elapsed().as_secs_f64();
            return Ok(());
        }
        if let Some(drive) = drive
            && list != List::Nothing
        {
            stats.listed += list_entered_folders(client, store, drive, &mut page, list)?;
        }
        stats.http_seconds += th.elapsed().as_secs_f64();
        let td = Instant::now();
        let (applied, obsolete) = store.apply_page(feed, &page)?;
        stats.db_seconds += td.elapsed().as_secs_f64();
        for path in obsolete {
            let _ = std::fs::remove_file(path);
        }
        stats.pages += 1;
        stats.changes += applied.changes;
        stats.upserts += applied.upserts;
        stats.unchanged += applied.unchanged;
        stats.deletes += applied.deletes;
        stats.last_seq = page.last_seq;
        tracing::debug!(
            pages = stats.pages,
            changes = stats.changes,
            pending = page.pending,
            "page applied"
        );
        if page.pending == 0 {
            return Ok(());
        }
    }
}

/// H1: a folder that enters a shared drive (moved in by its owner, or from another drive of
/// the same owner) comes through the drive's feed **without its files**: the server only
/// rewrites the paths of folders, and filters the feed by path. The folders of the page that
/// the store does not know (or every one, `List::Every`) are listed through the drive's routes
/// (recursively, sub-folders unknown too), and their content is appended to the page, applied
/// in the same transaction (an interrupted pull lists again). A listing error fails the pull
/// like the feed's, except for a folder that is no longer there. Returns how many items were
/// added.
fn list_entered_folders(
    client: &Client,
    store: &Store,
    drive: &str,
    page: &mut crate::model::ChangesPage,
    list: List,
) -> Result<u64> {
    let mut todo: Vec<String> = Vec::new();
    for c in &page.results {
        if let Some(d) = c.doc.as_ref()
            && !c.is_deleted()
            && d.is_dir()
            && !d.is_in_trash()
            && (list == List::Every || store.node_by_id(&c.id)?.is_none())
        {
            todo.push(c.id.clone());
        }
    }
    let mut seen = std::collections::HashSet::new();
    let mut gone = std::collections::HashSet::new();
    let mut extra = Vec::new();
    while let Some(id) = todo.pop() {
        if !seen.insert(id.clone()) {
            continue;
        }
        let children = match client.list_dir(Some(drive), &id) {
            // Deleted, or moved out of the drive, since the feed was read: the feed will say so.
            // Unless the whole drive is refused. Left out of the page, the folder stays unknown:
            // it is listed if the feed brings it again.
            Err(Error::NotFound(e)) => {
                check_opens(client, store, drive)?;
                tracing::warn!(drive, folder = id, "folder not listed: {e}");
                if store.node_by_id(&id)?.is_none() {
                    gone.insert(id);
                }
                continue;
            }
            r => r?,
        };
        for doc in children {
            if doc.is_dir() && store.node_by_id(&doc.id)?.is_none() {
                todo.push(doc.id.clone());
            }
            extra.push(crate::model::Change {
                id: doc.id.clone(),
                seq: page.last_seq.clone(),
                deleted: false,
                doc: Some(doc),
                changes: Vec::new(),
            });
        }
    }
    let there = |c: &crate::model::Change| c.is_deleted() || !gone.contains(&c.id);
    page.results.retain(there);
    extra.retain(there);
    if !extra.is_empty() {
        tracing::info!(
            drive,
            folders = seen.len(),
            items = extra.len(),
            "folders entered the shared drive: listed"
        );
    }
    let n = extra.len() as u64;
    page.results.extend(extra);
    Ok(n)
}

#[cfg(test)]
pub(crate) mod testserver {
    //! Minimal HTTP/1.1 server for tests (one thread, Connection: close).
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    pub struct Request {
        pub method: String,
        pub target: String,
        pub headers: Vec<(String, String)>,
        pub body: Vec<u8>,
    }

    impl Request {
        pub fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.as_str())
        }
    }

    /// Status 0: the connection is cut, the answer is lost.
    pub type Handler = dyn Fn(&Request) -> (u16, Vec<u8>) + Send + Sync;
    /// A handler that also sets response headers.
    pub type HandlerH = dyn Fn(&Request) -> (u16, Vec<(String, String)>, Vec<u8>) + Send + Sync;

    /// Starts the server; returns its base URL and the log of request targets.
    pub fn start(handler: Arc<Handler>) -> (String, Arc<Mutex<Vec<String>>>) {
        serve(wrap(handler), false)
    }

    /// Same, one thread per connection (concurrent requests).
    pub fn start_threaded(handler: Arc<Handler>) -> (String, Arc<Mutex<Vec<String>>>) {
        serve(wrap(handler), true)
    }

    /// Same as [`start`], with response headers (e.g. `Retry-After`).
    pub fn start_with_headers(handler: Arc<HandlerH>) -> (String, Arc<Mutex<Vec<String>>>) {
        serve(handler, false)
    }

    fn wrap(h: Arc<Handler>) -> Arc<HandlerH> {
        Arc::new(move |r: &Request| {
            let (s, b) = h(r);
            (s, Vec::new(), b)
        })
    }

    fn serve(handler: Arc<HandlerH>, threaded: bool) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        let log2 = log.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                let (h, l) = (handler.clone(), log2.clone());
                if threaded {
                    std::thread::spawn(move || handle(stream, &h, &l));
                } else {
                    handle(stream, &h, &l);
                }
            }
        });
        (format!("http://{addr}"), log)
    }

    fn handle(mut stream: std::net::TcpStream, handler: &Arc<HandlerH>, log2: &Mutex<Vec<String>>) {
        {
            {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() {
                    return;
                }
                let mut parts = line.split_whitespace();
                let method = parts.next().unwrap_or("").to_owned();
                let target = parts.next().unwrap_or("").to_owned();
                let mut headers = Vec::new();
                loop {
                    let mut h = String::new();
                    reader.read_line(&mut h).unwrap();
                    let h = h.trim_end();
                    if h.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = h.split_once(':') {
                        headers.push((k.trim().to_owned(), v.trim().to_owned()));
                    }
                }
                let len: usize = headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, v)| v.parse().ok())
                    .unwrap_or(0);
                let mut body = vec![0; len];
                reader.read_exact(&mut body).unwrap();
                log2.lock().unwrap().push(format!("{method} {target}"));
                let req = Request {
                    method,
                    target,
                    headers,
                    body,
                };
                let (status, extra, body) = handler(&req);
                if status == 0 {
                    return;
                }
                let extra: String = extra.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
                let head = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nContent-Type: application/json\r\n{extra}Connection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testserver;
    use super::*;
    use crate::api::Credentials;
    use std::sync::Arc;

    fn client(base: &str) -> Client {
        Client::new(&Credentials {
            instance: base.into(),
            access_token: "t".into(),
        })
        .unwrap()
    }

    #[test]
    fn paginated_initial_then_incremental() {
        let handler: Arc<testserver::Handler> = Arc::new(|req| {
            assert!(req.target.starts_with("/files/_changes?"), "{}", req.target);
            assert!(req.target.contains("include_docs=true"));
            assert!(!req.target.contains("include_file_path"));
            assert!(req.target.contains("fields=_id"), "{}", req.target);
            assert_eq!(req.header("authorization"), Some("Bearer t"));
            let body = if req.target.contains("since=0&") {
                r#"{"last_seq":"2-x","pending":1,"results":[
                  {"id":"io.cozy.files.root-dir","seq":"1-x","doc":{"_id":"io.cozy.files.root-dir","_rev":"1-r","type":"directory","path":"/"}},
                  {"id":"d1","seq":"2-x","doc":{"_id":"d1","_rev":"1-d","type":"directory","name":"D","dir_id":"io.cozy.files.root-dir","path":"/D"}}]}"#
            } else if req.target.contains("since=2-x&") {
                r#"{"last_seq":"3-x","pending":0,"results":[
                  {"id":"f1","seq":"3-x","changes":[{"rev":"1-f"}],"doc":{"type":"file","name":"a.txt","dir_id":"d1","size":"3","md5sum":"kAFQmDzST7DWlj99KOF/cg=="}}]}"#
            } else {
                r#"{"last_seq":"3-x","pending":0,"results":[]}"#
            };
            (200, body.as_bytes().to_vec())
        });
        let (base, log) = testserver::start(handler);
        let c = client(&base);
        let mut s = Store::open_in_memory().unwrap();
        let st = pull(&c, &mut s, 2).unwrap();
        assert_eq!((st.pages, st.changes, st.upserts), (2, 3, 3));
        assert_eq!(st.last_seq, "3-x");
        let f = s.resolve("/D/a.txt").unwrap().expect("file ingested");
        assert_eq!(
            (f.id.as_str(), f.rev.as_str()),
            ("f1", "1-f"),
            "id/rev from the change row"
        );
        // Incremental: one request, nothing new.
        let st = pull(&c, &mut s, 2).unwrap();
        assert_eq!((st.pages, st.changes), (0, 0));
        assert_eq!(log.lock().unwrap().len(), 3);
    }

    /// H1 (EDGE-SD-01): a folder that enters a shared drive comes through its feed without
    /// its files; it is listed through the drive's routes (all pages, sub-folders too).
    #[test]
    fn folder_entering_a_drive_is_listed() {
        let handler: Arc<testserver::Handler> = Arc::new(|req| {
            let t = req.target.as_str();
            let body = if t.starts_with("/sharings/drives/S1/_changes?") && t.contains("since=1-d&")
            {
                r#"{"last_seq":"3-d","pending":0,"results":[
                  {"id":"newd","seq":"2-d","doc":{"_id":"newd","_rev":"2-n","type":"directory","name":"Rapports","dir_id":"droot","path":"/E/Rapports"}},
                  {"id":"nsub","seq":"3-d","doc":{"_id":"nsub","_rev":"2-s","type":"directory","name":"Annexes","dir_id":"newd","path":"/E/Rapports/Annexes"}}]}"#
            } else if t.starts_with("/sharings/drives/S1/_changes?") {
                r#"{"last_seq":"3-d","pending":0,"results":[]}"#
            } else if t == "/sharings/drives/S1/newd?page%5Blimit%5D=1000" {
                r#"{"data":{"id":"newd"},"links":{"next":"/sharings/drives/S1/newd?page%5Bcursor%5D=c2"},"included":[
                  {"type":"io.cozy.files","id":"nf","meta":{"rev":"1-f"},"attributes":{"type":"file","name":"r1.txt","dir_id":"newd","size":"2","md5sum":"m1"}}]}"#
            } else if t == "/sharings/drives/S1/newd?page%5Bcursor%5D=c2" {
                r#"{"data":{"id":"newd"},"included":[
                  {"type":"io.cozy.files","id":"nsub","meta":{"rev":"2-s"},"attributes":{"type":"directory","name":"Annexes","dir_id":"newd","path":"/E/Rapports/Annexes"}}]}"#
            } else if t == "/sharings/drives/S1/nsub?page%5Blimit%5D=1000" {
                r#"{"data":{"id":"nsub"},"included":[
                  {"type":"io.cozy.files","id":"nf2","meta":{"rev":"1-g"},"attributes":{"type":"file","name":"r2.txt","dir_id":"nsub","size":"2","md5sum":"m2"}},
                  {"type":"io.cozy.files","id":"tr","meta":{"rev":"1-t"},"attributes":{"type":"file","name":"x","dir_id":"nsub","trashed":true}}]}"#
            } else {
                panic!("unexpected {t}");
            };
            (200, body.as_bytes().to_vec())
        });
        let (base, log) = testserver::start(handler);
        let c = client(&base);
        let mut s = drive_store(Some("1-d"));
        let st = pull_feed(&c, &mut s, "drive:S1", 100).unwrap();
        assert_eq!(st.listed, 3, "r1.txt, Annexes (again), r2.txt");
        for (p, id) in [
            ("/Drives partagés/E/Rapports/r1.txt", "nf"),
            ("/Drives partagés/E/Rapports/Annexes/r2.txt", "nf2"),
        ] {
            let n = s.resolve(p).unwrap().unwrap_or_else(|| panic!("{p}"));
            assert_eq!((n.id.as_str(), n.feed.as_str()), (id, "drive:S1"));
        }
        assert!(
            s.node_by_id("tr").unwrap().is_none(),
            "trashed items skipped"
        );
        // Known folders are not listed again.
        let n = log.lock().unwrap().len();
        pull_feed(&c, &mut s, "drive:S1", 100).unwrap();
        assert_eq!(log.lock().unwrap().len(), n + 1);
    }

    /// A store that knows the shared drive S1, shown as « E », its feed read up to `seq`.
    fn drive_store(seq: Option<&str>) -> Store {
        let mut s = Store::open_in_memory().unwrap();
        add_drive(&mut s, "S1", "droot", "E", seq);
        s
    }

    fn add_drive(s: &mut Store, sid: &str, root_id: &str, name: &str, seq: Option<&str>) {
        s.upsert_share(&crate::store::Share {
            sharing_id: sid.into(),
            kind: "drive".into(),
            root_id: root_id.into(),
            name: name.into(),
            read_only: false,
            owner: None,
            instance: None,
        })
        .unwrap();
        s.ensure_drive_root(sid, root_id, name).unwrap();
        if let Some(seq) = seq {
            let page = serde_json::json!({"last_seq": seq, "pending": 0, "results": []});
            s.apply_page(&drive_feed(sid), &serde_json::from_value(page).unwrap())
                .unwrap();
        }
    }

    /// A page of the feed of S1: folders `D…` under its root, files `f…` in the folder named after them.
    fn drive_page(last_seq: &str, pending: u64, ids: &[&str]) -> Vec<u8> {
        let results: Vec<_> = ids
            .iter()
            .map(|id| {
                let doc = match id.strip_prefix('f') {
                    Some(dir) => serde_json::json!({"type": "file", "name": "a.txt", "dir_id": format!("D{dir}"), "size": "1", "md5sum": "m"}),
                    None => serde_json::json!({"type": "directory", "name": id, "dir_id": "droot", "path": format!("/E/{id}")}),
                };
                serde_json::json!({"id": id, "seq": last_seq, "changes": [{"rev": "1-r"}], "doc": doc})
            })
            .collect();
        serde_json::json!({"last_seq": last_seq, "pending": pending, "results": results})
            .to_string()
            .into_bytes()
    }

    /// The answer to the listing of the folder `D<n>`: its file.
    fn drive_folder(n: &str) -> Vec<u8> {
        serde_json::json!({"data": {"id": format!("D{n}")}, "included": [{"type": "io.cozy.files", "id": format!("f{n}"),
            "meta": {"rev": "1-r"}, "attributes": {"type": "file", "name": "a.txt", "dir_id": format!("D{n}"), "size": "1", "md5sum": "m"}}]})
        .to_string()
        .into_bytes()
    }

    /// The root of S1, for a member who may open it, and what the others get for anything but the feed.
    fn drive_root() -> (u16, Vec<u8>) {
        (200, br#"{"data":{"type":"io.cozy.files","id":"droot","attributes":{"type":"directory","name":"E"}}}"#.to_vec())
    }
    fn refused() -> (u16, Vec<u8>) {
        (404, br#"{"errors":[{"status":"404","title":"Not Found","detail":"shared drive target not found"}]}"#.to_vec())
    }

    /// What the server was asked, in short: `since=2-d`, or the folder listed.
    fn asked(log: &std::sync::Mutex<Vec<String>>) -> Vec<String> {
        let log = std::mem::take(&mut *log.lock().unwrap());
        log.iter()
            .map(|t| {
                let t = t.trim_start_matches("GET /sharings/drives/S1/");
                let t = t.trim_start_matches("_changes?");
                t.split(['&', '?']).next().unwrap().to_owned()
            })
            .collect()
    }

    /// The first pull of a drive reads its feed, whatever the number of pages, without asking for each folder. D3 enters the
    /// drive meanwhile, without its file: only that one is listed. Cut in the middle, the pull goes on where it was.
    #[test]
    fn first_pull_of_a_drive_only_lists_what_entered_meanwhile() {
        let cut = std::sync::atomic::AtomicBool::new(true);
        let handler: Arc<testserver::Handler> = Arc::new(move |req| {
            let has = |s: &str| req.target.contains(s);
            match () {
                _ if has("since=now&") => (200, drive_page("4-d", 0, &[])),
                _ if has("since=0&") => (200, drive_page("2-d", 3, &["D1", "f1"])),
                _ if has("since=2-d&") && cut.swap(false, std::sync::atomic::Ordering::Relaxed) => {
                    (503, Vec::new())
                }
                _ if has("since=2-d&") => (200, drive_page("5-d", 0, &["D2", "f2", "D3"])),
                _ if has("since=4-d&") => (200, drive_page("5-d", 0, &["D3"])),
                _ if has("since=5-d&") => (200, drive_page("5-d", 0, &[])),
                _ if has("/D3?") => (200, drive_folder("3")),
                _ if has("/droot") => drive_root(),
                _ => (500, format!("unexpected {}", req.target).into_bytes()),
            }
        });
        let (base, log) = testserver::start(handler);
        let c = client(&base);
        let mut s = drive_store(None);
        assert!(
            pull_feed(&c, &mut s, "drive:S1", 2)
                .unwrap_err()
                .is_unavailable()
        );
        assert_eq!(asked(&log), ["droot", "since=now", "since=0", "since=2-d"]);
        let st = pull_feed(&c, &mut s, "drive:S1", 2).unwrap();
        assert_eq!(asked(&log), ["since=2-d", "since=4-d", "D3"]);
        assert_eq!((st.listed, st.last_seq.as_str()), (1, "5-d"));
        for d in ["D1", "D2", "D3"] {
            let p = format!("/Drives partagés/E/{d}/a.txt");
            assert!(s.resolve(&p).unwrap().is_some(), "{p}");
        }
        // Then one request, as for any feed.
        pull_feed(&c, &mut s, "drive:S1", 2).unwrap();
        assert_eq!(asked(&log), ["since=5-d"]);
    }

    /// The drives of a round are asked four at a time, not one by one, and pulled in order. One that is refused (S2) or
    /// never read (S5) changes nothing for the others.
    #[test]
    fn the_drives_of_a_round_are_asked_four_at_a_time() {
        let waiting = (std::sync::Mutex::new(0), std::sync::Condvar::new());
        let handler: Arc<testserver::Handler> = Arc::new(move |req| {
            let target = req.target.trim_start_matches("/sharings/drives/");
            let (drive, target) = target.split_once('/').unwrap();
            let is = |s: &str| target.starts_with(s);
            if is("_changes?since=1-d&") {
                // No answer before the four drives already read are asked.
                let mut n = waiting.0.lock().unwrap();
                *n += 1;
                waiting.1.notify_all();
                let limit = std::time::Duration::from_secs(5);
                let (_n, late) = waiting.1.wait_timeout_while(n, limit, |n| *n < 4).unwrap();
                if late.timed_out() || drive == "S2" {
                    return refused();
                }
            }
            if !is("_changes?") {
                return drive_root();
            }
            let file = serde_json::json!({"id": format!("{drive}-file"), "seq": "2-d", "changes": [{"rev": "1-r"}],
                "doc": {"type": "file", "name": "a.txt", "dir_id": format!("{drive}-root"), "size": "1", "md5sum": "m"}});
            let results = if is("_changes?since=1-d&") || is("_changes?since=0&") {
                vec![file]
            } else {
                vec![]
            };
            let page = serde_json::json!({"last_seq": "2-d", "pending": 0, "results": results});
            (200, page.to_string().into_bytes())
        });
        let (base, log) = testserver::start_threaded(handler);
        let c = client(&base);
        let mut s = Store::open_in_memory().unwrap();
        for (sid, seq) in [
            ("S1", Some("1-d")),
            ("S2", Some("1-d")),
            ("S3", Some("1-d")),
            ("S4", Some("1-d")),
            ("S5", None),
        ] {
            add_drive(&mut s, sid, &format!("{sid}-root"), sid, seq);
        }
        let mut drives = Drives::to_pull(&s).unwrap();
        let mut pulled = Vec::new();
        while let Some((drive, stats)) = drives.pull_next(&c, &mut s, 100) {
            pulled.push((drive, stats.map(|p| p.changes).ok()));
            if pulled.len() == 1 {
                assert_eq!(log.lock().unwrap().len(), 4, "S5 waits for its turn");
            }
        }
        let expected = [
            ("S1", Some(1)),
            ("S2", None),
            ("S3", Some(1)),
            ("S4", Some(1)),
            ("S5", Some(1)),
        ];
        assert_eq!(
            pulled,
            expected.map(|(drive, changes)| (drive.to_owned(), changes))
        );
        for (drive, changes) in pulled {
            let p = format!("/Drives partagés/{drive}/a.txt");
            assert_eq!(s.resolve(&p).unwrap().is_some(), changes.is_some(), "{p}");
        }
    }

    /// A drive asked before its turn, then sent back to the start of its feed (`resync`): the answer is dropped.
    #[test]
    fn an_answer_asked_from_another_position_is_dropped() {
        let handler: Arc<testserver::Handler> = Arc::new(|req| match req.target.as_str() {
            t if t.contains("since=1-d&") => (200, drive_page("2-d", 0, &[])),
            t if t.contains("/_changes?") => (200, drive_page("3-d", 0, &[])),
            _ => drive_root(),
        });
        let (base, log) = testserver::start(handler);
        let c = client(&base);
        let mut s = drive_store(Some("1-d"));
        add_drive(&mut s, "S2", "root2", "F", Some("1-d"));
        let mut drives = Drives::to_pull(&s).unwrap();
        let (_, first) = drives.pull_next(&c, &mut s, 100).unwrap();
        assert_eq!(first.unwrap().last_seq, "2-d");
        assert_eq!(log.lock().unwrap().len(), 2, "S2 is already asked");
        s.reset_feeds().unwrap();
        let (_, second) = drives.pull_next(&c, &mut s, 100).unwrap();
        assert_eq!(second.unwrap().since, "0");
        let again = |t: &String| t.contains("/S2/_changes?since=0&");
        assert!(log.lock().unwrap().iter().any(again));
    }

    /// A folder deleted, or moved out of the drive, between the feed and its listing: the rest of the drive goes on.
    #[test]
    fn a_folder_gone_before_it_is_listed_does_not_stop_the_drive() {
        let handler: Arc<testserver::Handler> = Arc::new(|req| match req.target.as_str() {
            t if t.contains("since=1-d&") => (200, drive_page("3-d", 0, &["D1", "D2"])),
            t if t.contains("/D1?") => (200, drive_folder("1")),
            t if t.ends_with("/droot") => drive_root(),
            _ => refused(),
        });
        let (base, _) = testserver::start(handler);
        let mut s = drive_store(Some("1-d"));
        let st = pull_feed(&client(&base), &mut s, "drive:S1", 100).unwrap();
        assert_eq!((st.listed, st.last_seq.as_str()), (1, "3-d"));
        assert!(s.resolve("/Drives partagés/E/D1/a.txt").unwrap().is_some());
    }

    /// A folder (D2, or DS found in D1) that leaves the drive before it is listed, then comes back: it is listed when the
    /// feed brings it again, so it must not be known in between.
    #[test]
    fn a_folder_that_comes_back_is_listed() {
        const DS_IN_D1: &str = r#"{"data":{"id":"D1"},"included":[{"type":"io.cozy.files","id":"DS","meta":{"rev":"1-r"},
            "attributes":{"type":"directory","name":"DS","dir_id":"D1","path":"/E/D1/DS"}}]}"#;
        let back = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let is_back = back.clone();
        let handler: Arc<testserver::Handler> = Arc::new(move |req| {
            let back = is_back.load(std::sync::atomic::Ordering::Relaxed);
            match req.target.as_str() {
                t if t.contains("since=1-d&") => (200, drive_page("3-d", 0, &["D1", "D2"])),
                t if t.contains("since=3-d&") => (200, drive_page("5-d", 0, &["D2", "DS"])),
                t if t.contains("/D1?") => (200, DS_IN_D1.as_bytes().to_vec()),
                t if t.contains("/D2?") && back => (200, drive_folder("2")),
                t if t.contains("/DS?") && back => (200, drive_folder("S")),
                t if t.ends_with("/droot") => drive_root(),
                _ => refused(),
            }
        });
        let (base, _) = testserver::start(handler);
        let c = client(&base);
        let mut s = drive_store(Some("1-d"));
        pull_feed(&c, &mut s, "drive:S1", 100).unwrap();
        back.store(true, std::sync::atomic::Ordering::Relaxed);
        pull_feed(&c, &mut s, "drive:S1", 100).unwrap();
        let missing: Vec<_> = ["D1", "D2", "DS", "f2", "fS"]
            .into_iter()
            .filter(|id| s.node_by_id(id).unwrap().is_none())
            .collect();
        assert_eq!(missing, Vec::<&str>::new());
    }

    /// The server gives the feed of a drive but refuses all it holds (a member it does not see as ready): the drive is
    /// refused, not shown with files that never open. Also when an earlier version read a part of it.
    #[test]
    fn a_drive_whose_root_is_refused_adds_nothing() {
        let handler: Arc<testserver::Handler> = Arc::new(|req| match req.target.as_str() {
            t if t.contains("/_changes?") => (200, drive_page("3-d", 0, &["D1", "f1"])),
            _ => refused(),
        });
        let (base, log) = testserver::start(handler);
        for (seq, requests) in [
            (None, vec!["droot"]),
            (Some("1-d"), vec!["since=1-d", "D1", "droot"]),
        ] {
            let mut s = drive_store(seq);
            let e = pull_feed(&client(&base), &mut s, "drive:S1", 100).unwrap_err();
            assert!(matches!(e, Error::NotFound(_)), "{e:?}");
            assert_eq!(asked(&log), requests);
            assert!(s.resolve("/Drives partagés/E/D1").unwrap().is_none());
            assert_eq!(s.last_seq("drive:S1").unwrap().as_deref(), seq);
        }
    }

    /// A drive refused at the last round, that an earlier version read a part of: its next page (up to 5 000 changes) is
    /// not asked again at every round, only whether the drive opens. Once it does, its rounds are those of any drive.
    #[test]
    fn a_refused_drive_is_not_read_again_before_it_opens() {
        let opens = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let open = opens.clone();
        let handler: Arc<testserver::Handler> = Arc::new(move |req| match req.target.as_str() {
            t if t.contains("since=1-d&") => (200, drive_page("3-d", 0, &["D1", "f1"])),
            t if t.contains("/_changes?") => (200, drive_page("3-d", 0, &[])),
            _ if !open.load(std::sync::atomic::Ordering::Relaxed) => refused(),
            t if t.contains("/D1?") => (200, drive_folder("1")),
            _ => drive_root(),
        });
        let (base, log) = testserver::start(handler);
        let c = client(&base);
        let mut s = drive_store(Some("1-d"));
        let round = |s: &mut Store| {
            let mut drives = Drives::to_pull(s).unwrap();
            drives.pull_next(&c, s, 100).unwrap().1
        };
        for requests in [
            vec!["since=1-d", "D1", "droot"],
            vec!["droot"],
            vec!["droot"],
        ] {
            let e = round(&mut s).unwrap_err();
            assert!(matches!(e, Error::NotFound(_)), "{e:?}");
            assert_eq!(asked(&log), requests);
        }
        opens.store(true, std::sync::atomic::Ordering::Relaxed);
        for requests in [vec!["droot", "since=1-d", "D1"], vec!["since=3-d"]] {
            round(&mut s).unwrap();
            assert_eq!(asked(&log), requests);
        }
        assert!(s.resolve("/Drives partagés/E/D1/a.txt").unwrap().is_some());
    }

    #[test]
    fn unreachable_server_is_a_network_error() {
        let c = client("http://127.0.0.1:1");
        let mut s = Store::open_in_memory().unwrap();
        let err = pull(&c, &mut s, 10).unwrap_err();
        assert!(err.is_network(), "{err:?}");
    }
}
