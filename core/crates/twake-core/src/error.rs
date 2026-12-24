use std::io;

/// Errors of the core library. `Network` is kept apart so that callers can tell
/// "offline / server unreachable" from real failures.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("network error (server unreachable?): {0}")]
    Network(String),
    #[error("HTTP {status}: {body}")]
    Http { status: u16, body: String },
    /// Transient server-side failure (5xx, 429 Too Many Requests, 408): the request may
    /// succeed later. `retry_after`: seconds asked by the server (`Retry-After`), if any.
    // The marker "(server unavailable, retried later)" is matched by `Store::retrying_ops`.
    #[error("HTTP {status} (server unavailable, retried later): {body}")]
    Unavailable {
        status: u16,
        retry_after: Option<u64>,
        body: String,
    },
    /// The server answered, but the body stopped in the middle (connection cut): not "offline".
    #[error("answer cut in the middle: {0}")]
    Interrupted(String),
    #[error("integrity error: expected md5 {expected}, got {actual}")]
    Integrity { expected: String, actual: String },
    #[error("not found: {0}")]
    NotFound(String),
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    /// The server refused the credentials and they could not be renewed (sign in again).
    #[error("authentication: {0}")]
    Auth(String),
    #[error("{0}")]
    Other(String),
}

impl Error {
    /// True when the error means the server could not be reached (offline mode).
    pub fn is_network(&self) -> bool {
        matches!(self, Error::Network(_))
    }

    /// True for a transient server error (5xx, 429, 408): retried later with a backoff, the
    /// change stays queued (BUG-EDGE-5).
    pub fn is_unavailable(&self) -> bool {
        matches!(self, Error::Unavailable { .. })
    }

    /// Delay asked by the server (`Retry-After`, seconds), for an [`Error::Unavailable`].
    pub fn retry_after(&self) -> Option<u64> {
        match self {
            Error::Unavailable { retry_after, .. } => *retry_after,
            _ => None,
        }
    }

    /// True when a local disk is full (pending folder, cache or database could not be written).
    pub fn is_disk_full(&self) -> bool {
        match self {
            Error::Io(io) => io.kind() == io::ErrorKind::StorageFull,
            Error::Db(rusqlite::Error::SqliteFailure(f, _)) => {
                f.code == rusqlite::ErrorCode::DiskFull
            }
            _ => false,
        }
    }

    /// Classifies a failed HTTP answer: transient statuses become [`Error::Unavailable`].
    pub fn from_status(status: u16, retry_after: Option<u64>, body: String) -> Self {
        match status {
            404 => Error::NotFound(body),
            408 | 429 | 500..=599 => Error::Unavailable {
                status,
                retry_after,
                body,
            },
            _ => Error::Http { status, body },
        }
    }

    /// True when the account must be authorized again (token rejected, refresh refused).
    pub fn is_auth(&self) -> bool {
        matches!(self, Error::Auth(_) | Error::Http { status: 401, .. })
    }
}

impl From<reqwest::Error> for Error {
    fn from(e: reqwest::Error) -> Self {
        if let Some(status) = e.status() {
            return Error::from_status(status.as_u16(), None, e.to_string());
        }
        if e.is_connect() || e.is_timeout() || e.is_request() || e.is_body() {
            // Keep the full source chain: "error sending request" alone is useless.
            let mut msg = e.to_string();
            let mut src = std::error::Error::source(&e);
            while let Some(s) = src {
                msg.push_str(": ");
                msg.push_str(&s.to_string());
                src = s.source();
            }
            return Error::Network(msg);
        }
        Error::Other(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// `Retry-After` header value in seconds (delta-seconds form; an HTTP date is ignored).
pub fn parse_retry_after(v: Option<&str>) -> Option<u64> {
    v.and_then(|v| v.trim().parse::<u64>().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transient_statuses_are_unavailable() {
        for s in [500, 502, 503, 504, 429, 408] {
            assert!(
                Error::from_status(s, None, String::new()).is_unavailable(),
                "{s}"
            );
        }
        for s in [400, 403, 409, 412, 413, 422] {
            assert!(
                !Error::from_status(s, None, String::new()).is_unavailable(),
                "{s}"
            );
        }
        assert!(matches!(
            Error::from_status(404, None, String::new()),
            Error::NotFound(_)
        ));
        assert_eq!(
            Error::from_status(503, parse_retry_after(Some(" 7 ")), String::new()).retry_after(),
            Some(7)
        );
        assert_eq!(
            parse_retry_after(Some("Wed, 21 Oct 2015 07:28:00 GMT")),
            None
        );
    }
}
