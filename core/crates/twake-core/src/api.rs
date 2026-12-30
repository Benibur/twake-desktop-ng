//! Blocking client for the Twake files API (cozy-stack `/files`).
//!
//! Blocking on purpose: FUSE callbacks are synchronous and run on fuser worker threads.
//! The realtime WebSocket (signal only) will need an async runtime later.

use crate::model::{ChangesPage, FileDoc, JsonApiFile};
use crate::secrets::{Account, SecretStore};
use crate::util::Md5Writer;
use crate::{Error, Result};
use std::io::Write;
use std::net::ToSocketAddrs;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

/// DNS resolution has its own timeout: `connect_timeout` does not cover it, and with the
/// network down a `getaddrinfo` call was seen blocking for 30 s.
const DNS_TIMEOUT: Duration = Duration::from_secs(4);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
#[cfg(any(target_os = "linux", target_os = "android"))]
const TCP_USER_TIMEOUT: Duration = Duration::from_secs(8);
/// Whole-request timeout of content transfers (a 2 GB file on a slow link takes long; a
/// dead connection is caught by `TCP_USER_TIMEOUT` and the keepalive instead).
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(24 * 3600);
/// Fields of `io.cozy.files` docs used by the client (changes feed `fields` option).
/// `cozyMetadata.favorite` and `referenced_by`: favourites and sharings views of the Drive
/// window offline (lot 8; nested fields are supported by the stack's `fields`).
const CHANGES_FIELDS: &str = "_id,_rev,_deleted,type,name,dir_id,size,md5sum,mime,trashed,executable,updated_at,path,cozyMetadata.favorite,referenced_by";

/// Content of an upload: a file streamed from disk (pending folder), with its size and md5,
/// counted in the transfer registry under the item's inode (byte progress).
#[derive(Debug, Clone)]
pub struct UploadSource {
    pub path: std::path::PathBuf,
    pub size: u64,
    pub md5: String,
    pub ino: Option<u64>,
}

impl UploadSource {
    fn body(&self) -> Result<reqwest::blocking::Body> {
        let f = std::fs::File::open(&self.path)?;
        let transfer = crate::transfer::transfers().start_for(
            crate::transfer::Direction::Upload,
            self.size,
            self.ino,
        );
        Ok(reqwest::blocking::Body::sized(
            crate::transfer::CountingReader {
                inner: std::io::BufReader::with_capacity(256 * 1024, f),
                transfer,
            },
            self.size,
        ))
    }
}

/// System resolver (`getaddrinfo` on a blocking thread) bounded by [`DNS_TIMEOUT`].
struct TimeoutResolver;

impl reqwest::dns::Resolve for TimeoutResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let lookup = tokio::task::spawn_blocking(move || {
                (host.as_str(), 0)
                    .to_socket_addrs()
                    .map(|it| it.collect::<Vec<_>>())
            });
            match tokio::time::timeout(DNS_TIMEOUT, lookup).await {
                Ok(Ok(Ok(addrs))) => Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs),
                Ok(Ok(Err(e))) => Err(e.into()),
                Ok(Err(join)) => Err(join.into()),
                Err(_) => Err(format!("DNS lookup timed out after {DNS_TIMEOUT:?}").into()),
            }
        })
    }
}

/// Credentials: instance URL + OAuth access token (from `bin/stack token` in tests).
#[derive(Debug, Clone)]
pub struct Credentials {
    pub instance: String,
    pub access_token: String,
}

impl Credentials {
    /// Reads the JSON printed by `bin/stack token <instance>`.
    pub fn from_json(json: &str) -> Result<Self> {
        let v: serde_json::Value = serde_json::from_str(json)?;
        let get = |k: &str| {
            v.get(k)
                .and_then(|x| x.as_str())
                .map(str::to_owned)
                .ok_or_else(|| Error::Other(format!("token file: missing \"{k}\"")))
        };
        Ok(Self {
            instance: get("instance")?,
            access_token: get("access_token")?,
        })
    }
}

pub struct Client {
    base: String,
    token: RwLock<String>,
    /// Account + its store, when the token can be refreshed (refresh_token grant) and the
    /// new tokens persisted. The mutex also serializes refreshes.
    auth: Option<Auth>,
    http: reqwest::blocking::Client,
}

struct Auth {
    store: Arc<dyn SecretStore>,
    account: Mutex<Account>,
}

/// Result of a download: bytes written and their base64 md5.
pub struct Downloaded {
    pub size: u64,
    pub md5: String,
}

impl Client {
    pub fn new(creds: &Credentials) -> Result<Self> {
        Self::build(&creds.instance, &creds.access_token, None)
    }

    /// Client for a stored account: on a 401, the access token is renewed with the refresh
    /// token (or re-read from the store, if the UI re-authorized meanwhile) and the new
    /// tokens are written back to `store`.
    pub fn with_account(account: Account, store: Arc<dyn SecretStore>) -> Result<Self> {
        let (instance, token) = (account.instance.clone(), account.access_token.clone());
        Self::build(
            &instance,
            &token,
            Some(Auth {
                store,
                account: Mutex::new(account),
            }),
        )
    }

    fn build(instance: &str, token: &str, auth: Option<Auth>) -> Result<Self> {
        let builder = reqwest::blocking::Client::builder()
            .user_agent(concat!("twake-desktop-ng/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(CONNECT_TIMEOUT)
            .dns_resolver(Arc::new(TimeoutResolver));
        // A pooled keep-alive connection whose network went away would otherwise hang
        // until the kernel retransmission timeout (~30 s seen): abort once sent data
        // stays unacknowledged for a few seconds. (Linux only in reqwest.)
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let builder = builder.tcp_user_timeout(TCP_USER_TIMEOUT);
        let http = builder
            .tcp_keepalive(Duration::from_secs(15))
            .pool_idle_timeout(Duration::from_secs(60))
            // Whole-request timeout: generous, large downloads stream through it.
            .timeout(Duration::from_secs(600))
            .build()?;
        Ok(Self {
            base: instance.trim_end_matches('/').to_owned(),
            token: RwLock::new(token.to_owned()),
            auth,
            http,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base
    }

    fn check(resp: reqwest::blocking::Response) -> Result<reqwest::blocking::Response> {
        let status = resp.status();
        if status.is_success() {
            return Ok(resp);
        }
        let retry_after = crate::error::parse_retry_after(
            resp.headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok()),
        );
        let body = resp.text().unwrap_or_default();
        let body: String = body.chars().take(500).collect();
        // 5xx / 429 / 408 → Unavailable (retried later), 404 → NotFound, others → Http.
        Err(Error::from_status(status.as_u16(), retry_after, body))
    }

    /// Current access token (changes after a refresh).
    pub fn access_token(&self) -> String {
        self.token.read().unwrap().clone()
    }

    /// Sends `rb` with the current token; on a 401, refreshes the token once and retries.
    fn send(&self, rb: reqwest::blocking::RequestBuilder) -> Result<reqwest::blocking::Response> {
        let tok = self.access_token();
        let retry = if self.auth.is_some() {
            rb.try_clone()
        } else {
            None
        };
        let resp = rb.bearer_auth(&tok).send()?;
        let Some(r) = retry else { return Ok(resp) };
        match resp.status().as_u16() {
            401 => {}
            // cozy-stack answers 400 "Expired token" / "Invalid JWT token" for a bad token.
            400 => {
                let body = resp.text().unwrap_or_default();
                if !(body.contains("Expired token") || body.contains("Invalid JWT token")) {
                    return Err(Error::Http {
                        status: 400,
                        body: body.chars().take(500).collect(),
                    });
                }
            }
            _ => return Ok(resp),
        }
        let new = self.refresh(&tok)?;
        Ok(r.bearer_auth(new).send()?)
    }

    /// Forces a refresh of the access token (`twake-sync account refresh`).
    pub fn refresh_now(&self) -> Result<String> {
        let tok = self.access_token();
        self.refresh(&tok)
    }

    /// Renews the access token that was rejected (`failed`). Another thread may have done
    /// it already, or the UI may have stored a new account (re-authorization): then that
    /// token is used. Otherwise `POST /auth/access_token` (refresh_token grant), and the
    /// new tokens are persisted in the secret store.
    fn refresh(&self, failed: &str) -> Result<String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| Error::Auth("access token rejected (HTTP 401)".into()))?;
        let mut acc = auth.account.lock().unwrap();
        if acc.access_token != failed {
            return Ok(acc.access_token.clone());
        }
        match auth.store.load() {
            Ok(Some(stored))
                if stored.instance == acc.instance && stored.access_token != failed =>
            {
                tracing::info!("auth: using the token stored by the app");
                *acc = stored;
                *self.token.write().unwrap() = acc.access_token.clone();
                return Ok(acc.access_token.clone());
            }
            Ok(_) => {}
            Err(e) => tracing::warn!("auth: cannot re-read the account: {e}"),
        }
        let (Some(refresh), Some(cid), Some(secret)) = (
            acc.refresh_token.clone(),
            acc.client_id.clone(),
            acc.client_secret.clone(),
        ) else {
            return Err(Error::Auth(
                "access token rejected and no refresh token: sign in again".into(),
            ));
        };
        let resp = self
            .http
            .post(format!("{}/auth/access_token", self.base))
            .header("Accept", "application/json")
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh.as_str()),
                ("client_id", cid.as_str()),
                ("client_secret", secret.as_str()),
            ])
            .send()?;
        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            let body: String = resp.text().unwrap_or_default().chars().take(200).collect();
            // A server in trouble is not a refused refresh: retried later, no "sign in again".
            if matches!(status, 408 | 429 | 500..=599) {
                return Err(Error::from_status(status, None, body));
            }
            return Err(Error::Auth(format!(
                "token refresh refused (HTTP {status}): {body}"
            )));
        }
        let v: serde_json::Value = resp.json()?;
        let new = v["access_token"]
            .as_str()
            .filter(|t| !t.is_empty())
            .ok_or_else(|| Error::Auth("token refresh: no access_token in the answer".into()))?
            .to_owned();
        acc.access_token = new.clone();
        if let Some(r) = v["refresh_token"].as_str().filter(|r| !r.is_empty()) {
            acc.refresh_token = Some(r.to_owned());
        }
        if let Some(sc) = v["scope"].as_str() {
            acc.scope = Some(sc.to_owned());
        }
        acc.updated_at = Some(crate::util::now_s());
        *self.token.write().unwrap() = new.clone();
        tracing::info!(store = %auth.store.describe(), "auth: access token refreshed");
        if let Err(e) = auth.store.save(&acc) {
            tracing::warn!("auth: refreshed token not persisted: {e}");
        }
        Ok(new)
    }

    /// Used and total bytes of the account (`GET /settings/disk-usage`; needs the
    /// `io.cozy.settings` scope). `total` is None without quota.
    pub fn disk_usage(&self) -> Result<(u64, Option<u64>)> {
        let v = self.get_json("/settings/disk-usage")?;
        let a = &v["data"]["attributes"];
        let num = |x: &serde_json::Value| {
            x.as_u64()
                .or_else(|| x.as_str().and_then(|s| s.parse().ok()))
        };
        let used = num(&a["used"]).unwrap_or(0);
        Ok((used, num(&a["quota"]).filter(|q| *q > 0)))
    }

    /// Base of the files routes: `/files` for the personal drive, `/sharings/drives/:id`
    /// for a shared drive (same sub-routes: `_changes`, `download/:id`, `:dir-id`, `:id`,
    /// `trash/:id`).
    fn files_base(&self, drive: Option<&str>) -> String {
        match drive {
            None => format!("{}/files", self.base),
            Some(d) => format!("{}/sharings/drives/{}", self.base, d),
        }
    }

    /// GET returning JSON.
    pub fn get_json(&self, path: &str) -> Result<serde_json::Value> {
        let resp = self.send(
            self.http
                .get(format!("{}{}", self.base, path))
                .header("Accept", "application/vnd.api+json"),
        )?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Public name of the account (`GET /settings/instance`), used in conflict copy names.
    pub fn public_name(&self) -> Result<Option<String>> {
        let v = self.get_json("/settings/instance")?;
        Ok(v.pointer("/data/attributes/public_name")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned))
    }

    /// Restores `id` from the Twake trash (`POST /files/trash/:id`). Returns the restored doc.
    pub fn restore(&self, drive: Option<&str>, id: &str) -> Result<JsonApiFile> {
        let url = format!("{}/trash/{}", self.files_base(drive), id);
        let resp = self.send(self.http.post(url))?;
        Ok(Self::check(resp)?.json()?)
    }

    /// One page of the changes feed of the personal drive.
    ///
    /// `include_file_path` is not requested: directories always carry their `path` (enough
    /// to detect the trash), files are placed by `dir_id`, and computing the path of every
    /// file costs the server one directory lookup per file.
    ///
    /// Only the fields the client uses are requested (`fields`, ~4x smaller pages) and the
    /// response is gzip-compressed: with a real network latency, the transfer of the pages
    /// dominates the initial sync. `_id`/`_rev` are then taken from the change rows.
    pub fn changes(&self, drive: Option<&str>, since: &str, limit: u32) -> Result<ChangesPage> {
        let url = format!("{}/_changes", self.files_base(drive));
        let limit = limit.to_string();
        let resp = self.send(self.http.get(url).query(&[
            ("since", since),
            ("limit", limit.as_str()),
            ("include_docs", "true"),
            ("fields", CHANGES_FIELDS),
        ]))?;
        let body = Self::check(resp)?.bytes()?;
        let mut page: ChangesPage = serde_json::from_slice(&body)?;
        page.fill_ids();
        Ok(page)
    }

    /// Streams the content of file `id` into `out`, computing its md5 on the fly.
    pub fn download<W: Write>(&self, drive: Option<&str>, id: &str, out: W) -> Result<Downloaded> {
        let url = format!("{}/download/{}", self.files_base(drive), id);
        let mut resp = Self::check(self.send(self.http.get(url).timeout(TRANSFER_TIMEOUT))?)?;
        let mut w = Md5Writer::new(out);
        // Not `Response::copy_to`, which calls everything a decoding error.
        std::io::copy(&mut resp, &mut w).map_err(|e| match e.downcast::<reqwest::Error>() {
            // The server answered: a failure from here on is a cut answer, not "offline".
            Ok(read) => match Error::from(read) {
                Error::Network(m) => Error::Interrupted(m),
                other => other,
            },
            Err(write) => Error::Io(write), // of `out`: the disk is full, the reader gave up
        })?;
        let size = w.written;
        let (mut out, md5) = w.finish();
        out.flush()?;
        Ok(Downloaded { size, md5 })
    }

    /// Sends a request built by `build` (called again for the retry, so that a streamed
    /// body can be reopened); on a 401 / expired token, refreshes the token once.
    fn send_built(
        &self,
        build: &dyn Fn() -> Result<reqwest::blocking::RequestBuilder>,
    ) -> Result<reqwest::blocking::Response> {
        let tok = self.access_token();
        let resp = build()?.bearer_auth(&tok).send()?;
        if self.auth.is_none() {
            return Ok(resp);
        }
        match resp.status().as_u16() {
            401 => {}
            400 => {
                let body = resp.text().unwrap_or_default();
                if !(body.contains("Expired token") || body.contains("Invalid JWT token")) {
                    return Err(Error::Http {
                        status: 400,
                        body: body.chars().take(500).collect(),
                    });
                }
            }
            _ => return Ok(resp),
        }
        let new = self.refresh(&tok)?;
        Ok(build()?.bearer_auth(new).send()?)
    }

    /// Creates a file in directory `dir_id` (`POST /files/:dir-id?Type=file&Name=…`), the
    /// content streamed from `src` (never read whole into memory).
    pub fn upload_new(
        &self,
        drive: Option<&str>,
        dir_id: &str,
        name: &str,
        src: &UploadSource,
    ) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), dir_id);
        let resp = self.send_built(&|| {
            Ok(self
                .http
                .post(&url)
                .query(&[("Type", "file"), ("Name", name)])
                .header("Content-MD5", &src.md5)
                .header("Content-Type", "application/octet-stream")
                .timeout(TRANSFER_TIMEOUT)
                .body(src.body()?))
        })?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Replaces the content of file `id` (`PUT /files/:id`), only if its revision is
    /// still `if_match` (412 otherwise: someone changed it meanwhile → conflict). Streamed.
    pub fn upload_update(
        &self,
        drive: Option<&str>,
        id: &str,
        if_match: &str,
        src: &UploadSource,
    ) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), id);
        let resp = self.send_built(&|| {
            Ok(self
                .http
                .put(&url)
                .header("Content-MD5", &src.md5)
                .header("If-Match", if_match)
                .header("Content-Type", "application/octet-stream")
                .timeout(TRANSFER_TIMEOUT)
                .body(src.body()?))
        })?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Creates directory `name` in `dir_id` (`POST /files/:dir-id?Type=directory&Name=…`).
    pub fn mkdir(&self, drive: Option<&str>, dir_id: &str, name: &str) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), dir_id);
        let resp = self.send(
            self.http
                .post(url)
                .query(&[("Type", "directory"), ("Name", name)]),
        )?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Copies file `id` next to itself under `name` (`POST /files/:id/copy?Name=…`), on the
    /// server only. A name already taken gets a suffix there (« nom (2) »).
    pub fn copy(&self, drive: Option<&str>, id: &str, name: &str) -> Result<JsonApiFile> {
        let url = format!("{}/{}/copy", self.files_base(drive), id);
        let resp = self.send(self.http.post(url).query(&[("Name", name)]))?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Renames and/or moves `id` (`PATCH /files/:id`), only if its revision is still `if_match`.
    pub fn rename_move(
        &self,
        drive: Option<&str>,
        id: &str,
        if_match: &str,
        name: &str,
        dir_id: &str,
    ) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), id);
        let body = serde_json::json!({"data": {"type": "io.cozy.files", "id": id,
            "attributes": {"name": name, "dir_id": dir_id}}});
        let resp = self.send(
            self.http
                .patch(url)
                .header("If-Match", if_match)
                .header("Content-Type", "application/vnd.api+json")
                .body(serde_json::to_vec(&body)?),
        )?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Sets the executable bit of file `id` (`PATCH /files/:id`), only if its revision is
    /// still `if_match`.
    pub fn set_executable(
        &self,
        drive: Option<&str>,
        id: &str,
        if_match: &str,
        executable: bool,
    ) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), id);
        let body = serde_json::json!({"data": {"type": "io.cozy.files", "id": id,
            "attributes": {"executable": executable}}});
        let resp = self.send(
            self.http
                .patch(url)
                .header("If-Match", if_match)
                .header("Content-Type", "application/vnd.api+json")
                .body(serde_json::to_vec(&body)?),
        )?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Moves a file or directory across a shared drive boundary (`POST /sharings/drives/move`,
    /// see cozy-stack `docs/shared-drives.md`): personal drive ↔ shared drive, or between
    /// shared drives. Each side is `(instance, sharing_id)` for a shared drive, `None` for the
    /// personal drive. On the same instance (our own drive, or two drives of one owner) the
    /// server only changes `dir_id` (same id, same history); across instances it copies the
    /// content server-side and deletes the source: the answer carries a **new id**.
    pub fn drive_move(
        &self,
        source: Option<(&str, &str)>,
        id: &str,
        is_dir: bool,
        dest: Option<(&str, &str)>,
        dest_dir: &str,
    ) -> Result<JsonApiFile> {
        let mut src = serde_json::Map::new();
        if let Some((instance, sid)) = source {
            src.insert("instance".into(), instance.into());
            src.insert("sharing_id".into(), sid.into());
        }
        src.insert(if is_dir { "dir_id" } else { "file_id" }.into(), id.into());
        let mut dst = serde_json::Map::new();
        if let Some((instance, sid)) = dest {
            dst.insert("instance".into(), instance.into());
            dst.insert("sharing_id".into(), sid.into());
        }
        dst.insert("dir_id".into(), dest_dir.into());
        let body = serde_json::json!({"source": src, "dest": dst, "copy": false});
        let resp = self.send(
            self.http
                .post(format!("{}/sharings/drives/move", self.base))
                .header("Content-Type", "application/json")
                .header("Accept", "application/vnd.api+json")
                .body(serde_json::to_vec(&body)?),
        )?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Metadata of `id` (`GET /files/:id`, or the shared drive route).
    pub fn file_meta(&self, drive: Option<&str>, id: &str) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), id);
        let resp = self.send(
            self.http
                .get(url)
                .header("Accept", "application/vnd.api+json"),
        )?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Children of directory `dir_id` (`GET /files/:dir-id`, or the shared drive route), all
    /// pages, outside the trash, in the shape of changes-feed docs. A folder that enters a
    /// shared drive comes through the drive's feed without its files (the server only
    /// rewrites the folders' paths): listing it is the only way to get them (H1).
    pub fn list_dir(&self, drive: Option<&str>, dir_id: &str) -> Result<Vec<FileDoc>> {
        let mut url = format!("{}/{}?page%5Blimit%5D=1000", self.files_base(drive), dir_id);
        let mut out = Vec::new();
        loop {
            let resp = self.send(
                self.http
                    .get(&url)
                    .header("Accept", "application/vnd.api+json"),
            )?;
            let v: serde_json::Value = Self::check(resp)?.json()?;
            for item in v["included"].as_array().cloned().unwrap_or_default() {
                let f: JsonApiFile = serde_json::from_value(serde_json::json!({"data": item}))?;
                let doc = f.into_doc()?;
                if !doc.is_in_trash() {
                    out.push(doc);
                }
            }
            match v["links"]["next"].as_str() {
                Some(next) if next.starts_with('/') => url = format!("{}{}", self.base, next),
                Some(next) if next.starts_with("http") => url = next.to_owned(),
                _ => return Ok(out),
            }
        }
    }

    /// Moves `id` to the Twake trash (`DELETE /files/:id`), only if its revision is still
    /// `if_match` (empty: whatever its revision). Returns the trashed document.
    pub fn trash(&self, drive: Option<&str>, id: &str, if_match: &str) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), id);
        let resp = self.send(self.http.delete(url).header("If-Match", if_match))?;
        Ok(Self::check(resp)?.json()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::FileStore;
    use crate::sync::testserver;

    fn account(base: &str, refresh: Option<&str>) -> Account {
        Account {
            version: 1,
            instance: base.to_owned(),
            client_id: Some("cid".into()),
            client_secret: Some("csecret".into()),
            access_token: "old".into(),
            refresh_token: refresh.map(str::to_owned),
            ..Default::default()
        }
    }

    fn tmp_store(name: &str) -> Arc<FileStore> {
        let dir = std::env::temp_dir().join(format!("tdesk-api-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Arc::new(FileStore::new(dir.join("tok.json")))
    }

    const NAME: &[u8] = br#"{"data":{"attributes":{"public_name":"Ui"}}}"#;

    #[test]
    fn expired_token_is_refreshed_once_and_persisted() {
        let (base, log) = testserver::start(Arc::new(|req| {
            if req.target == "/auth/access_token" {
                let body = String::from_utf8_lossy(&req.body).to_string();
                assert!(body.contains("grant_type=refresh_token"), "{body}");
                assert!(body.contains("refresh_token=r1"), "{body}");
                assert!(body.contains("client_secret=csecret"), "{body}");
                return (
                    200,
                    br#"{"access_token":"new","token_type":"bearer","refresh_token":"r2","scope":"io.cozy.files"}"#.to_vec(),
                );
            }
            match req.header("authorization") {
                Some("Bearer new") => (200, NAME.to_vec()),
                _ => (401, br#"{"error":"Invalid JWT token"}"#.to_vec()),
            }
        }));
        let store = tmp_store("refresh");
        let acc = account(&base, Some("r1"));
        store.save(&acc).unwrap();
        let c = Client::with_account(acc, store.clone()).unwrap();
        assert_eq!(c.public_name().unwrap().as_deref(), Some("Ui"));
        assert_eq!(c.access_token(), "new");
        // Second call: no new refresh.
        assert_eq!(c.public_name().unwrap().as_deref(), Some("Ui"));
        let targets = log.lock().unwrap().clone();
        assert_eq!(
            targets
                .iter()
                .filter(|t| t.contains("/auth/access_token"))
                .count(),
            1,
            "{targets:?}"
        );
        let saved = store.load().unwrap().unwrap();
        assert_eq!(saved.access_token, "new");
        assert_eq!(saved.refresh_token.as_deref(), Some("r2"));
        assert!(saved.updated_at.is_some());
        store.delete().unwrap();
    }

    #[test]
    fn token_stored_by_the_app_is_adopted_without_refresh() {
        let (base, log) = testserver::start(Arc::new(|req| match req.header("authorization") {
            Some("Bearer fromapp") => (200, NAME.to_vec()),
            // What cozy-stack answers for an expired token.
            _ => (
                400,
                br#"{"errors":[{"status":"400","detail":"Expired token"}]}"#.to_vec(),
            ),
        }));
        let store = tmp_store("adopt");
        let c = Client::with_account(account(&base, Some("r1")), store.clone()).unwrap();
        let mut newer = account(&base, Some("r9"));
        newer.access_token = "fromapp".into();
        store.save(&newer).unwrap();
        assert_eq!(c.public_name().unwrap().as_deref(), Some("Ui"));
        assert!(!log.lock().unwrap().iter().any(|t| t.contains("/auth/")));
        store.delete().unwrap();
    }

    #[test]
    fn refused_refresh_is_an_auth_error() {
        let (base, _) = testserver::start(Arc::new(|req| {
            if req.target == "/auth/access_token" {
                (400, br#"{"error":"invalid_grant"}"#.to_vec())
            } else {
                (401, b"{}".to_vec())
            }
        }));
        let store = tmp_store("refused");
        let c = Client::with_account(account(&base, Some("r1")), store.clone()).unwrap();
        let e = c.public_name().unwrap_err();
        assert!(e.is_auth(), "{e}");
        // Without a refresh token (bin/stack token): auth error, no refresh request.
        let c = Client::with_account(account(&base, None), store.clone()).unwrap();
        assert!(c.public_name().unwrap_err().is_auth());
    }

    /// The disk is full, or the reader gave up: not a bad answer of the server.
    #[test]
    fn a_content_that_cannot_be_written_is_an_io_error() {
        struct Full;
        impl Write for Full {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                Err(std::io::ErrorKind::StorageFull.into())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let (base, _) = testserver::start(Arc::new(|_| (200, b"abc".to_vec())));
        let c = Client::with_account(account(&base, None), tmp_store("full")).unwrap();
        let e = c.download(None, "f1", Full).err().unwrap();
        assert!(e.is_disk_full(), "{e:?}");
    }
}
