//! Remote → local ingest: reads `/files/_changes` from the stored `last_seq` (0 at first
//! launch, which returns the whole tree page by page) and applies each page to the store.

use crate::api::Client;
use crate::store::Store;
use crate::{PERSONAL_FEED, Result};
use std::time::Instant;

/// Changes per page. With 50 ms of RTT, fewer and bigger pages win (2 000: 0.53 s per page
/// over kernel TCP; 10 000: 1.09 s): 5 000 balances round trips and server cost per request.
pub const PAGE_SIZE: u32 = 5000;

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

/// Pulls every pending change of one feed (personal drive or `drive:<id>`).
pub fn pull_feed(
    client: &Client,
    store: &mut Store,
    feed: &str,
    page_size: u32,
) -> Result<PullStats> {
    let t0 = Instant::now();
    let mut since = store.last_seq(feed)?.unwrap_or_else(|| "0".to_owned());
    let mut stats = PullStats {
        since: since.clone(),
        ..Default::default()
    };
    // A drive shown inside another drive or a shared folder (P50): its content comes with that
    // place (possibly found earlier in this very round).
    if let Some(drive) = crate::drive_of(feed)
        && let Some(enclosure) = store.drive_enclosure(drive)?
    {
        tracing::debug!(feed, enclosure, "nested shared drive: its feed is not read");
        stats.last_seq = since;
        return Ok(stats);
    }
    loop {
        let th = Instant::now();
        let mut page = client.changes(crate::drive_of(feed), &since, page_size)?;
        if page.results.is_empty() && page.last_seq == since {
            stats.http_seconds += th.elapsed().as_secs_f64();
            break;
        }
        // A first pull returns the whole drive: nothing to complete.
        if let Some(drive) = crate::drive_of(feed)
            && since != "0"
        {
            stats.listed += list_entered_folders(client, store, drive, &mut page)?;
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
        since = page.last_seq;
        tracing::debug!(
            pages = stats.pages,
            changes = stats.changes,
            pending = page.pending,
            "page applied"
        );
        if page.pending == 0 {
            break;
        }
    }
    stats.last_seq = since;
    stats.seconds = t0.elapsed().as_secs_f64();
    Ok(stats)
}

/// H1: a folder that enters a shared drive (moved in by its owner, or from another drive of
/// the same owner) comes through the drive's feed **without its files**: the server only
/// rewrites the paths of folders, and filters the feed by path. The folders of the page that
/// the store does not know are listed through the drive's routes (recursively, sub-folders
/// unknown too), and their content is appended to the page, applied in the same transaction
/// (an interrupted pull lists again). A listing error fails the pull like the feed's.
/// Returns how many items were added.
fn list_entered_folders(
    client: &Client,
    store: &Store,
    drive: &str,
    page: &mut crate::model::ChangesPage,
) -> Result<u64> {
    let mut todo: Vec<String> = Vec::new();
    for c in &page.results {
        if let Some(d) = c.doc.as_ref()
            && !c.is_deleted()
            && d.is_dir()
            && !d.is_in_trash()
            && store.node_by_id(&c.id)?.is_none()
        {
            todo.push(c.id.clone());
        }
    }
    let mut seen = std::collections::HashSet::new();
    let mut extra = Vec::new();
    while let Some(id) = todo.pop() {
        if !seen.insert(id.clone()) {
            continue;
        }
        for doc in client.list_dir(Some(drive), &id)? {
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
        use crate::store::Share;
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
        let mut s = Store::open_in_memory().unwrap();
        s.upsert_share(&Share {
            sharing_id: "S1".into(),
            kind: "drive".into(),
            root_id: "droot".into(),
            name: "E".into(),
            read_only: false,
            owner: None,
            instance: None,
        })
        .unwrap();
        s.ensure_drive_root("S1", "droot", "E").unwrap();
        s.apply_page(
            "drive:S1",
            &serde_json::from_str(r#"{"last_seq":"1-d","pending":0,"results":[]}"#).unwrap(),
        )
        .unwrap();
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

    #[test]
    fn unreachable_server_is_a_network_error() {
        let c = client("http://127.0.0.1:1");
        let mut s = Store::open_in_memory().unwrap();
        let err = pull(&c, &mut s, 10).unwrap_err();
        assert!(err.is_network(), "{err:?}");
    }
}
