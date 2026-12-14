//! Blocking client for the Twake files API (cozy-stack `/files`).
//!
//! Blocking on purpose: FUSE callbacks are synchronous and run on fuser worker threads.
//! The realtime WebSocket (signal only) will need an async runtime later.

use crate::model::{ChangesPage, JsonApiFile};
use crate::util::Md5Writer;
use crate::{Error, Result};
use std::io::Write;
use std::net::ToSocketAddrs;
use std::sync::Arc;
use std::time::Duration;

/// DNS resolution has its own timeout: `connect_timeout` does not cover it, and with the
/// network down a `getaddrinfo` call was seen blocking for 30 s.
const DNS_TIMEOUT: Duration = Duration::from_secs(4);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
#[cfg(any(target_os = "linux", target_os = "android"))]
const TCP_USER_TIMEOUT: Duration = Duration::from_secs(8);
/// Fields of `io.cozy.files` docs used by the client (changes feed `fields` option).
const CHANGES_FIELDS: &str =
    "_id,_rev,_deleted,type,name,dir_id,size,md5sum,mime,trashed,executable,updated_at,path";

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
    token: String,
    http: reqwest::blocking::Client,
}

/// Result of a download: bytes written and their base64 md5.
pub struct Downloaded {
    pub size: u64,
    pub md5: String,
}

impl Client {
    pub fn new(creds: &Credentials) -> Result<Self> {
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
            base: creds.instance.trim_end_matches('/').to_owned(),
            token: creds.access_token.clone(),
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
        let body = resp.text().unwrap_or_default();
        let body: String = body.chars().take(500).collect();
        if status.as_u16() == 404 {
            return Err(Error::NotFound(body));
        }
        Err(Error::Http {
            status: status.as_u16(),
            body,
        })
    }

    pub fn access_token(&self) -> &str {
        &self.token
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
        let resp = self
            .http
            .get(format!("{}{}", self.base, path))
            .bearer_auth(&self.token)
            .header("Accept", "application/vnd.api+json")
            .send()?;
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
        let resp = self.http.post(url).bearer_auth(&self.token).send()?;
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
        let resp = self
            .http
            .get(url)
            .bearer_auth(&self.token)
            .query(&[
                ("since", since),
                ("limit", limit.as_str()),
                ("include_docs", "true"),
                ("fields", CHANGES_FIELDS),
            ])
            .send()?;
        let body = Self::check(resp)?.bytes()?;
        let mut page: ChangesPage = serde_json::from_slice(&body)?;
        page.fill_ids();
        Ok(page)
    }

    /// Streams the content of file `id` into `out`, computing its md5 on the fly.
    pub fn download<W: Write>(&self, drive: Option<&str>, id: &str, out: W) -> Result<Downloaded> {
        let url = format!("{}/download/{}", self.files_base(drive), id);
        let mut resp = Self::check(self.http.get(url).bearer_auth(&self.token).send()?)?;
        let mut w = Md5Writer::new(out);
        resp.copy_to(&mut w)?;
        let size = w.written;
        let (mut out, md5) = w.finish();
        out.flush()?;
        Ok(Downloaded { size, md5 })
    }

    /// Creates a file in directory `dir_id` (`POST /files/:dir-id?Type=file&Name=…`).
    pub fn upload_new(
        &self,
        drive: Option<&str>,
        dir_id: &str,
        name: &str,
        data: Vec<u8>,
        md5: &str,
    ) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), dir_id);
        let resp = self
            .http
            .post(url)
            .bearer_auth(&self.token)
            .query(&[("Type", "file"), ("Name", name)])
            .header("Content-MD5", md5)
            .header("Content-Type", "application/octet-stream")
            .body(data)
            .send()?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Replaces the content of file `id` (`PUT /files/:id`), only if its revision is
    /// still `if_match` (412 otherwise: someone changed it meanwhile → conflict).
    pub fn upload_update(
        &self,
        drive: Option<&str>,
        id: &str,
        if_match: &str,
        data: Vec<u8>,
        md5: &str,
    ) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), id);
        let resp = self
            .http
            .put(url)
            .bearer_auth(&self.token)
            .header("Content-MD5", md5)
            .header("If-Match", if_match)
            .header("Content-Type", "application/octet-stream")
            .body(data)
            .send()?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Creates directory `name` in `dir_id` (`POST /files/:dir-id?Type=directory&Name=…`).
    pub fn mkdir(&self, drive: Option<&str>, dir_id: &str, name: &str) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), dir_id);
        let resp = self
            .http
            .post(url)
            .bearer_auth(&self.token)
            .query(&[("Type", "directory"), ("Name", name)])
            .send()?;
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
        let resp = self
            .http
            .patch(url)
            .bearer_auth(&self.token)
            .header("If-Match", if_match)
            .header("Content-Type", "application/vnd.api+json")
            .body(serde_json::to_vec(&body)?)
            .send()?;
        Ok(Self::check(resp)?.json()?)
    }

    /// Moves `id` to the Twake trash (`DELETE /files/:id`), only if its revision is still
    /// `if_match`. Returns the trashed document.
    pub fn trash(&self, drive: Option<&str>, id: &str, if_match: &str) -> Result<JsonApiFile> {
        let url = format!("{}/{}", self.files_base(drive), id);
        let resp = self
            .http
            .delete(url)
            .bearer_auth(&self.token)
            .header("If-Match", if_match)
            .send()?;
        Ok(Self::check(resp)?.json()?)
    }
}
