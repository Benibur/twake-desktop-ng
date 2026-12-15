use std::io;

/// Errors of the core library. `Network` is kept apart so that callers can tell
/// "offline / server unreachable" from real failures.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("network error (server unreachable?): {0}")]
    Network(String),
    #[error("HTTP {status}: {body}")]
    Http { status: u16, body: String },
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

    /// True when the account must be authorized again (token rejected, refresh refused).
    pub fn is_auth(&self) -> bool {
        matches!(self, Error::Auth(_) | Error::Http { status: 401, .. })
    }
}

impl From<reqwest::Error> for Error {
    fn from(e: reqwest::Error) -> Self {
        if let Some(status) = e.status() {
            return Error::Http {
                status: status.as_u16(),
                body: e.to_string(),
            };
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
