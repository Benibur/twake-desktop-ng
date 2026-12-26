//! Local full-text index of the files whose content is on the device (spec
//! `docs/specs/index-plein-texte.md`, ADR 028).
//!
//! - [`engine`]: the tantivy index (`<data_dir>/index/tantivy/`): one document per file, keyed by
//!   its server id, holding only its text. Names, paths, states and rights are read from the
//!   service's store at query time, so a rename or a move needs no reindexing.
//! - [`extract`]: text of a file (plain text and code, Markdown, HTML, CSV, PDF, Office Open XML,
//!   OpenDocument, RTF, e-mail), run by [`sandbox`] in a child process with memory, time and
//!   output limits: the files are not trusted.
//! - [`state`]: what was indexed (id, md5, outcome), in `<data_dir>/index/state.db`.
//! - [`indexer`]: background worker reconciling the index with the contents on the device.
//! - [`search`]: queries (words, "phrase", prefix of the last word) merged with the name search
//!   of the store.

pub mod engine;
pub mod extract;
pub mod indexer;
pub mod rpc;
pub mod sandbox;
pub mod search;
pub mod state;

use std::path::{Path, PathBuf};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("index: {0}")]
    Tantivy(#[from] tantivy::TantivyError),
    #[error("query: {0}")]
    Query(#[from] tantivy::query::QueryParserError),
    #[error("index state: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Core(#[from] twake_core::Error),
    #[error("{0}")]
    Other(String),
}

pub type Result<T> = std::result::Result<T, Error>;

/// Layout of the index folder of a data directory.
#[derive(Debug, Clone)]
pub struct Paths {
    pub root: PathBuf,
}

impl Paths {
    pub fn of(data_dir: &Path) -> Self {
        Self {
            root: data_dir.join("index"),
        }
    }
    pub fn tantivy(&self) -> PathBuf {
        self.root.join("tantivy")
    }
    pub fn state_db(&self) -> PathBuf {
        self.root.join("state.db")
    }

    /// Creates the folder, readable by the user only (S1: the index holds the text of the files).
    pub fn create(&self) -> Result<()> {
        std::fs::create_dir_all(self.tantivy())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }
}
