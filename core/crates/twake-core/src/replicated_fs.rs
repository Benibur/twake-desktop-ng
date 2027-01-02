//! What a **replicated** file system needs from the store (macOS File Provider, ADR 037).
//!
//! FUSE and Cloud Files read the store at each access. macOS keeps its own copy of the tree: it lists a folder once,
//! then only asks what changed since the last answer it got (its anchor). Hence:
//!
//! - a **log** (`replica_log`) with one row per item to tell the system about, the latest change winning. Deleted rows
//!   enter it by trigger, in the transaction that deletes them: a deletion is told even after a restart. Changed rows
//!   enter it at the end of an engine cycle ([`Store::replica_refresh`]), when the tree is consistent again;
//! - where the system shows an item ([`Place`]): in its folder, or in the system's trash, which shows the Twake trash;
//! - what only this computer knows about an item (`replica_items`): Finder tags, last opening, and « erased »: removed
//!   from the system's trash while it stays in the Twake trash (nothing is ever deleted for good, ADR 003);
//! - which contents are on this computer. The system keeps them, and the store only lists them, in the table of the content
//!   cache but without a file: the application shows the same figures as on Linux and Windows;
//! - what Twake has just added or changed (`replica_news`). The system deletes a folder in one go: nothing else tells what
//!   it held at that time from what came in it since.
//!
//! The system repeats a change until it is answered. Each one is therefore a single transaction: recorded in part, it would
//! be lost or made twice when the service stops in the middle.
//!
//! The tables exist only once [`Store::replica_init`] was called: nothing changes on Linux and Windows.

use crate::names::{fold_key, local_name, numbered, same_nfc};
use crate::store::{
    NODE_COLS, Node, Store, TMP_ID_PREFIX, bump_seq, create_local_dir, create_local_file,
    enqueue_restore, enqueue_upload, hidden_sql, live_id, local_move, local_trash, node, now_f,
    replace_target, set_local_content, snapshot_base, untrash_local,
};
use crate::{Error, ROOT_DIR_ID, Result, SHARED_WITH_ME_DIR_ID, SHORTCUT_MIME, TRASH_DIR_ID};
use rusqlite::{OptionalExtension, params};
use std::collections::HashSet;

const TABLES: &str = r#"
CREATE TABLE IF NOT EXISTS replica_log (
  n    INTEGER PRIMARY KEY AUTOINCREMENT,   -- position: what the anchors point to
  ino  INTEGER NOT NULL UNIQUE,
  gone REAL                                 -- row deleted then (Unix seconds); NULL: changed
);
CREATE TABLE IF NOT EXISTS replica_items (
  ino       INTEGER PRIMARY KEY,
  template  TEXT UNIQUE,                    -- identifier the system used before the item had one
  last_used REAL,
  arrived   REAL,                           -- content downloaded or saved here then (0: when is not known); NULL: not here
  mtime     REAL,                           -- date this computer gives to the content `mtime_md5`
  mtime_md5 TEXT,
  extra     TEXT,                           -- JSON object only the system's side reads (Finder tags...)
  trash_name TEXT,                          -- name the system gave it in its trash
  erased    INTEGER NOT NULL DEFAULT 0,
  shown     TEXT,                           -- name with a number (`number_twins`), given to it
  shown_in  INTEGER,                        --   in this folder
  shown_for TEXT                            --   for this name at Twake
);
CREATE INDEX IF NOT EXISTS replica_shown ON replica_items (shown_in) WHERE shown IS NOT NULL;
-- Rows the system is not told about for now: hidden ones (`hidden_sql`), or whose folder is not known yet.
CREATE TABLE IF NOT EXISTS replica_withheld (ino INTEGER PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS replica_row_gone AFTER DELETE ON nodes BEGIN
  INSERT OR REPLACE INTO replica_log (ino, gone) VALUES (old.ino, unixepoch('subsec'));
  DELETE FROM replica_items WHERE ino = old.ino;
  DELETE FROM replica_withheld WHERE ino = old.ino;
END;
-- Items Twake added, moved or gave another content, until the planner has seen them. Not our own changes coming back.
CREATE TABLE IF NOT EXISTS replica_news (ino INTEGER PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS replica_row_added AFTER INSERT ON nodes WHEN new.remote_seq IS NOT NULL BEGIN
  INSERT INTO replica_news SELECT new.ino WHERE new.ino NOT IN (SELECT ino FROM replica_news);
END;
CREATE TRIGGER IF NOT EXISTS replica_row_changed AFTER UPDATE OF remote_seq ON nodes
  WHEN new.md5 IS NOT coalesce(old.l_md5, old.md5) OR new.parent_id IS NOT coalesce(old.l_parent_id, old.parent_id) BEGIN
  INSERT INTO replica_news SELECT new.ino WHERE new.ino NOT IN (SELECT ino FROM replica_news);
END;
CREATE INDEX IF NOT EXISTS replica_deletions ON ops (ino) WHERE kind = 'trash';
"#;

/// SQL: the queued op `o` is a deletion that waits to be sent ([`Store::local_trash`]), and was not tried yet.
const HELD: &str = "o.kind = 'trash' AND +o.state = 'pending' AND o.attempts = 0 \
                    AND o.not_before > unixepoch('subsec')";

/// Deletions are kept this long in the log. For a system that asks from further back, see [`tell_again`].
const KEEP_GONE_S: f64 = 30.0 * 86400.0;

/// What the system is told of an item: another number when the service comes to tell more ([`tell_again`]).
const FORMAT: &str = "2";

/// Base revision given to an edit made on a content the store no longer has: never one of the server's.
const UNKNOWN_REV: &str = "0-unknown";

/// Position of the system in the changes of the tree. `generation` names the database: rebuilt, it gives other numbers
/// to the items, and nothing the system knows is valid any more.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Anchor {
    pub generation: String,
    pub n: i64,
}

impl std::fmt::Display for Anchor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.generation, self.n)
    }
}

impl std::str::FromStr for Anchor {
    type Err = Error;
    fn from_str(s: &str) -> Result<Self> {
        s.split_once('.')
            .and_then(|(g, n)| {
                Some(Anchor {
                    generation: g.to_owned(),
                    n: n.parse().ok()?,
                })
            })
            .ok_or_else(|| Error::Other(format!("not an anchor: {s:?}")))
    }
}

/// Where the system shows an item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// In folder `ino` (1: the root).
    Folder(u64),
    /// At the top of the system's trash.
    Trash,
}

/// Changes since an anchor: to apply in this order (an item moved out of a folder deleted since keeps its content).
#[derive(Debug)]
pub struct Changes {
    pub updated: Vec<(Node, Place)>,
    pub deleted: Vec<u64>,
    pub anchor: Anchor,
    pub more: bool,
}

/// What only this computer knows about an item.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct LocalAttrs {
    /// Last time the user opened it, as the system tells it (the disk limit goes by it).
    pub last_used: Option<f64>,
    /// Modification date of the visible content on this computer. The server has its own; giving it back to the system
    /// would change the date of a file under the application that has just saved it.
    pub mtime: Option<f64>,
    /// JSON object the service only keeps: Finder tags, extended attributes...
    pub extra: Option<String>,
    /// Name the system gave it in its trash, until it leaves it. The server may have another one there, and the system
    /// goes by its own to put the item back.
    pub trash_name: Option<String>,
}

/// A content saved on this computer.
pub struct NewContent<'a> {
    pub md5: &'a str,
    pub size: u64,
    /// Puts its file where the uploads are read from, for the item of this number, and gives its path. Called last: when
    /// the change fails all the same, removing the file is up to the caller.
    pub place: &'a dyn Fn(u64) -> Result<String>,
}

/// Version of the content of `n`: what the system gives back as the base of an edit.
pub fn content_version(n: &Node) -> String {
    match &n.md5 {
        _ if n.is_dir() => "dir".into(),
        Some(m) => m.clone(),
        None => format!("rev:{}", n.rev),
    }
}

/// SQL: row `a` was deleted on its own (it is at the top of the trash, wherever its folder is).
fn deleted_sql(a: &str) -> String {
    format!(
        "(coalesce({a}.l_trashed, 0) = 1 OR ({a}.id LIKE '{TMP_ID_PREFIX}%' AND {a}.trashed = 1))"
    )
}

impl Store {
    /// Creates the tables of a replicated file system. To call once the first pull is done: the system discovers what
    /// exists by listing the folders, the log only holds what changes afterwards.
    pub fn replica_init(&mut self) -> Result<()> {
        self.conn.execute_batch(TABLES)?;
        if self.meta_get("replica_generation")?.is_none() {
            let seq = self.local_seq()?;
            let generation: String =
                self.conn
                    .query_row("SELECT lower(hex(randomblob(8)))", [], |r| r.get(0))?;
            self.transaction(|tx| {
                tx.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('replica_generation', ?1), \
                     ('replica_seq', ?2), ('replica_purged', '0'), ('replica_format', ?3)",
                    params![generation, seq.to_string(), FORMAT],
                )?;
                withhold(tx, 0)?;
                number_twins(tx, 0)?;
                Ok(())
            })?;
        }
        self.replica_refresh()?;
        Ok(())
    }

    fn replica_number(&self, key: &str) -> Result<i64> {
        Ok(self
            .meta_get(key)?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0))
    }

    /// Current position.
    pub fn replica_anchor(&self) -> Result<Anchor> {
        Ok(Anchor {
            generation: self.meta_get("replica_generation")?.unwrap_or_default(),
            // The log is emptied of old deletions: its last number is kept by AUTOINCREMENT.
            n: self
                .conn
                .query_row(
                    "SELECT seq FROM sqlite_sequence WHERE name = 'replica_log'",
                    [],
                    |r| r.get(0),
                )
                .optional()?
                .unwrap_or(0),
        })
    }

    /// Enters in the log the rows changed since the last call. To call when the tree is consistent (end of an engine
    /// cycle, not between two pages of a feed). Returns the position after it.
    pub fn replica_refresh(&mut self) -> Result<Anchor> {
        let last = self.replica_number("replica_seq")?;
        let seq = self.local_seq()?;
        if seq > last {
            self.transaction(|tx| {
                // Read again inside the transaction: another connection may have written meanwhile.
                let seq: String =
                    tx.query_row("SELECT value FROM meta WHERE key = 'local_seq'", [], |r| {
                        r.get(0)
                    })?;
                tx.execute(
                    "INSERT OR REPLACE INTO replica_log (ino, gone) \
                     SELECT ino, NULL FROM nodes WHERE local_seq > ?1 ORDER BY local_seq, ino",
                    params![last],
                )?;
                withhold(tx, last)?;
                number_twins(tx, last)?;
                // The system reads again by itself a content it holds and that changed at Twake.
                list_held(tx, "n.local_seq > ?1", last)?;
                // Restored, here or elsewhere: shown again, and in the trash the next time it goes there.
                tx.execute(
                    "UPDATE replica_items SET erased = 0, trash_name = NULL \
                     WHERE (erased = 1 OR trash_name IS NOT NULL) AND ino IN \
                       (SELECT ino FROM nodes WHERE coalesce(l_trashed, trashed) = 0)",
                    [],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('replica_seq', ?1)",
                    params![seq],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO meta (key, value) SELECT 'replica_purged', max(n) \
                     FROM replica_log WHERE gone < ?1 HAVING max(n) IS NOT NULL",
                    params![now_f() - KEEP_GONE_S],
                )?;
                tx.execute(
                    "DELETE FROM replica_log WHERE gone < ?1",
                    params![now_f() - KEEP_GONE_S],
                )?;
                Ok(())
            })?;
        }
        self.replica_anchor()
    }

    /// At most `limit` changes since `from`, or `None` when `from` is no longer valid (other database, or too old): the
    /// system then goes on from the current one, and is told again later what it holds.
    pub fn replica_changes(&self, from: &Anchor, limit: usize) -> Result<Option<Changes>> {
        let now = self.replica_anchor()?;
        if from.generation != now.generation
            || from.n < self.replica_number("replica_purged")?
            || from.n > now.n
        {
            self.meta_set("replica_format", "")?;
            return Ok(None);
        }
        let mut st = self.conn.prepare_cached(
            "SELECT n, ino, gone IS NOT NULL FROM replica_log WHERE n > ?1 ORDER BY n LIMIT ?2",
        )?;
        let rows: Vec<(i64, i64, bool)> = st
            .query_map(params![from.n, limit as i64 + 1], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        let more = rows.len() > limit;
        let mut out = Changes {
            updated: Vec::new(),
            deleted: Vec::new(),
            anchor: from.clone(),
            more,
        };
        for (n, ino, gone) in rows.into_iter().take(limit) {
            out.anchor.n = n;
            let ino = ino as u64;
            let node = if gone { None } else { self.node_by_ino(ino)? };
            match node {
                Some(node) => match self.replica_place(&node)? {
                    Some(place) => out.updated.push((node, place)),
                    // The system's trash itself is not an item.
                    None if node.id == TRASH_DIR_ID => {}
                    None => out.deleted.push(ino),
                },
                None => out.deleted.push(ino),
            }
        }
        if !more {
            // What the log lost since (rows logged again) does not hold the anchor back.
            out.anchor.n = now.n.max(out.anchor.n);
        }
        Ok(Some(out))
    }

    /// Where the system shows `n`, `None` when it does not.
    pub fn replica_place(&self, n: &Node) -> Result<Option<Place>> {
        if n.id == ROOT_DIR_ID {
            return Ok(Some(Place::Folder(1)));
        }
        if n.id == TRASH_DIR_ID || self.replica_hidden(n)? {
            return Ok(None);
        }
        let Some(pid) = n.parent_id.as_deref() else {
            return Ok(None);
        };
        // Deleted here on its own (at the top of the trash wherever its folder is), or in the trash at Twake.
        let deleted = n.local_trashed == Some(true) || (n.is_tmp() && n.trashed);
        if deleted || pid == TRASH_DIR_ID {
            return Ok((!self.replica_erased(n.ino)?).then_some(Place::Trash));
        }
        let Some(parent) = self.node_by_id(pid)? else {
            return Ok(None); // its folder is not known yet: told when it is
        };
        if self.replica_any_erased()? {
            let mut line = vec![n.ino, parent.ino];
            line.extend(self.ancestors(&parent)?.iter().map(|a| a.ino));
            for ino in line {
                if self.replica_erased(ino)? {
                    return Ok(None);
                }
            }
        }
        Ok(Some(Place::Folder(parent.ino)))
    }

    /// At most `limit` items of `place` with a number above `after`, by number: a page stands on its own, whatever is
    /// renamed meanwhile.
    pub fn replica_children(&self, place: Place, after: u64, limit: usize) -> Result<Vec<Node>> {
        let deleted = deleted_sql("a");
        let (cond, parent) = match place {
            Place::Folder(ino) => {
                let folder = self
                    .node_by_ino(ino)?
                    .filter(Node::is_dir)
                    .ok_or_else(|| Error::NotFound(format!("folder {ino}")))?;
                (
                    format!(
                        "a.vis_parent = ?1 AND NOT {deleted} AND NOT {}",
                        hidden_sql("a")
                    ),
                    folder.id,
                )
            }
            Place::Trash => (
                format!("(a.vis_parent = ?1 OR {deleted})"),
                TRASH_DIR_ID.to_owned(),
            ),
        };
        let sql = format!(
            "SELECT {NODE_COLS} FROM nodes a WHERE {cond} AND a.ino > ?2 AND a.id != ?3 \
               AND NOT EXISTS (SELECT 1 FROM replica_items i WHERE i.ino = a.ino AND i.erased = 1) \
             ORDER BY a.ino LIMIT ?4"
        );
        let mut st = self.conn.prepare_cached(&sql)?;
        let rows = st.query_map(
            params![parent, after as i64, TRASH_DIR_ID, limit as i64],
            Node::from_row,
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Name the system shows for `ino`, named `name` at Twake: [`local_name`], with a number when another item of the
    /// folder has the same one for the system (ADR 020 § 6).
    pub fn replica_name(&self, ino: u64, name: &str) -> Result<String> {
        let shown: Option<String> = self
            .conn
            .prepare_cached(
                "SELECT shown FROM replica_items \
                 WHERE ino = ?1 AND shown_for = ?2 AND shown IS NOT NULL",
            )?
            .query_row(params![ino as i64, name], |r| r.get(0))
            .optional()?;
        Ok(shown.unwrap_or_else(|| local_name(name).into_owned()))
    }

    /// Item of `parent_id` the system shows under `name`.
    pub fn replica_child(&self, parent_id: &str, name: &str) -> Result<Option<Node>> {
        let mut st = self.conn.prepare_cached(
            "SELECT ino, shown FROM replica_items \
             WHERE shown IS NOT NULL AND shown_in = (SELECT ino FROM nodes WHERE id = ?1)",
        )?;
        let numbered: Vec<(i64, String)> = st
            .query_map(params![parent_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        for (ino, shown) in numbered {
            if same_nfc(&shown, name)
                && let Some(n) = self.node_by_ino(ino as u64)?
                && !n.trashed
                && n.parent_id.as_deref() == Some(parent_id)
                && self.replica_name(n.ino, &n.name)? == shown
            {
                return Ok(Some(n));
            }
        }
        Ok(match self.lookup_child(parent_id, name)? {
            Some(n) if same_nfc(&self.replica_name(n.ino, &n.name)?, name) => Some(n),
            _ => None,
        })
    }

    /// The user gave `ino` its own name back: free again, or the system would have refused it.
    pub fn replica_unnumber(&self, ino: u64) -> Result<()> {
        self.conn.execute(
            "UPDATE replica_items SET shown = NULL WHERE ino = ?1 AND shown IS NOT NULL",
            params![ino as i64],
        )?;
        Ok(())
    }

    fn replica_hidden(&self, n: &Node) -> Result<bool> {
        let candidate = n.id == SHARED_WITH_ME_DIR_ID
            || (n.mime.as_deref() == Some(SHORTCUT_MIME)
                && n.parent_id.as_deref() == Some(ROOT_DIR_ID));
        if !candidate {
            return Ok(false);
        }
        let sql = format!(
            "SELECT EXISTS (SELECT 1 FROM nodes a WHERE a.ino = ?1 AND {})",
            hidden_sql("a")
        );
        Ok(self
            .conn
            .prepare_cached(&sql)?
            .query_row(params![n.ino as i64], |r| r.get(0))?)
    }

    fn replica_erased(&self, ino: u64) -> Result<bool> {
        Ok(self
            .conn
            .prepare_cached(
                "SELECT EXISTS (SELECT 1 FROM replica_items WHERE ino = ?1 AND erased = 1)",
            )?
            .query_row(params![ino as i64], |r| r.get(0))?)
    }

    fn replica_any_erased(&self) -> Result<bool> {
        Ok(self
            .conn
            .prepare_cached("SELECT EXISTS (SELECT 1 FROM replica_items WHERE erased = 1)")?
            .query_row([], |r| r.get(0))?)
    }

    /// The user removed `ino` from the system's trash (or deleted it without going through it): no longer shown here,
    /// still in the Twake trash. A folder goes with what it holds, and the system is told so for each item.
    pub fn replica_erase(&mut self, ino: u64) -> Result<()> {
        self.transaction(|tx| erase(tx, ino))
    }

    /// The system deletes `ino` without going through its trash. The deletion waits `hold_s` seconds before it is sent, with
    /// the others ([`Store::local_trash`]), and at least `own_s` for this one alone. `base`: version of the content the system
    /// knows, when it says so. The server may have sent another one since then: the planner sees it, and that one stays.
    /// `known`: the server has the item, or is about to; nothing is left of it otherwise. Returns the contents not to send any
    /// more.
    pub fn replica_delete(
        &mut self,
        ino: u64,
        base: Option<&str>,
        known: bool,
        hold_s: f64,
        own_s: f64,
    ) -> Result<Vec<String>> {
        self.transaction(|tx| {
            if let Some(base) = base {
                made_on(tx, &node(tx, ino)?, base)?;
            }
            let obsolete = local_trash(tx, ino, hold_s, known)?;
            if known {
                tx.execute(
                    "UPDATE ops SET not_before = max(not_before, ?2) \
                     WHERE ino = ?1 AND kind = 'trash' AND state = 'pending'",
                    params![ino as i64, now_f() + own_s],
                )?;
                erase(tx, ino)?;
            }
            Ok(obsolete)
        })
    }

    /// In the folders deleted here, the items that are, or hold, something Twake added or changed since the planner last
    /// ran. `None` without a replicated file system.
    pub(crate) fn replica_unseen(&self) -> Result<Option<Vec<i64>>> {
        if !replicated(&self.conn)? {
            return Ok(None);
        }
        let mut st = self.conn.prepare_cached(
            "WITH RECURSIVE up(ino, parent) AS ( \
               SELECT ino, vis_parent FROM nodes WHERE ino IN (SELECT ino FROM replica_news) \
                 AND coalesce(l_trashed, trashed) = 0 \
               UNION SELECT p.ino, p.vis_parent FROM up JOIN nodes p ON p.id = up.parent \
                 WHERE coalesce(p.l_trashed, p.trashed) = 0) \
             SELECT up.ino FROM up JOIN nodes p ON p.id = up.parent WHERE p.l_trashed = 1 AND p.trashed = 0",
        )?;
        let inos = st.query_map([], |r| r.get(0))?;
        Ok(Some(inos.collect::<rusqlite::Result<_>>()?))
    }

    /// The planner has seen them.
    pub(crate) fn replica_seen(&self) -> Result<()> {
        if replicated(&self.conn)? {
            self.conn.execute("DELETE FROM replica_news", [])?;
        }
        Ok(())
    }

    /// Holds back, for `hold_s` seconds from now, the deletion of the file that the system showed as `name` in `parent_id`,
    /// if it was deleted here a moment ago. That one gives way: the file that gets its name now is a new version of it. The
    /// system does not tell that a file was renamed over another one: it asks to delete that one, then to give its name to
    /// the first, or to create it. What the caller needs for this change may take a while.
    ///
    /// False when there is none. Not a file put in the system's trash, nor one whose deletion is on its way to the server.
    pub fn replica_hold_deletion(&self, parent_id: &str, name: &str, hold_s: f64) -> Result<bool> {
        let Some(ino) = given_way(&self.conn, parent_id, name)? else {
            return Ok(false);
        };
        let held = self.conn.execute(
            &format!(
                "UPDATE ops AS o SET not_before = max(not_before, ?2) WHERE o.ino = ?1 AND {HELD}"
            ),
            params![ino as i64, now_f() + hold_s],
        )?;
        Ok(held > 0) // the engine may have just taken it
    }

    /// The file `ino` gets `name` in `parent_id`, and becomes a new version of the one that gives way
    /// ([`Store::replica_hold_deletion`]). `content` is its own, for when nothing of it is still to send. Returns the contents
    /// not to send any more, or `None` when no file gives way (nothing is changed).
    pub fn replica_replace(
        &mut self,
        ino: u64,
        parent_id: &str,
        name: &str,
        content: Option<&NewContent>,
    ) -> Result<Option<Vec<String>>> {
        self.transaction(|tx| replace(tx, ino, &live_id(tx, parent_id)?, name, content))
    }

    /// Creates `name` in `parent_id` for `template` (see [`Store::replica_created_for`]; empty: none): a file with its
    /// content, or a folder without one. `over`: the file is a new version of the one that gives way, if there is one
    /// ([`Store::replica_hold_deletion`]). Returns its number, and the contents not to send any more.
    pub fn replica_create(
        &mut self,
        parent_id: &str,
        name: &str,
        template: &str,
        content: Option<&NewContent>,
        over: bool,
    ) -> Result<(u64, Vec<String>)> {
        self.transaction(|tx| {
            // Deleted since the caller looked at it: nobody would ever see the new item.
            let parent_id = &live_id(tx, parent_id)?;
            let there: bool = tx
                .prepare_cached("SELECT EXISTS (SELECT 1 FROM nodes WHERE id = ?1)")?
                .query_row(params![parent_id], |r| r.get(0))?;
            if !there {
                return Err(Error::NotFound(format!("folder {parent_id}")));
            }
            let ino = match content {
                Some(_) => create_local_file(tx, parent_id, name)?,
                None => create_local_dir(tx, parent_id, name)?,
            };
            if !template.is_empty() {
                tx.execute(
                    "UPDATE replica_items SET template = NULL WHERE template = ?1",
                    params![template],
                )?;
                tx.execute(
                    "INSERT INTO replica_items (ino, template) VALUES (?1, ?2) \
                     ON CONFLICT (ino) DO UPDATE SET template = excluded.template",
                    params![ino as i64, template],
                )?;
            }
            if let Some(c) = content {
                save(tx, ino, "", c)?;
            }
            let obsolete = match over {
                true => replace(tx, ino, parent_id, name, None)?,
                false => None,
            };
            Ok((ino, obsolete.unwrap_or_default()))
        })
    }

    /// Gives `ino` a content, and queues it. `base`: version of the content the edit was made on, empty when it is not
    /// known. The server may have sent another one since the system showed the file: the planner then sees two versions
    /// and keeps both. Returns the file of the content this one replaces before it was sent.
    pub fn replica_save(&mut self, ino: u64, base: &str, c: &NewContent) -> Result<Option<String>> {
        self.transaction(|tx| save(tx, ino, base, c))
    }

    /// Item created for `template`, the identifier the system gives again when it repeats a creation whose answer it
    /// did not get.
    pub fn replica_created_for(&self, template: &str) -> Result<Option<Node>> {
        let ino: Option<i64> = self
            .conn
            .query_row(
                "SELECT ino FROM replica_items WHERE template = ?1",
                params![template],
                |r| r.get(0),
            )
            .optional()?;
        match ino {
            Some(i) => self.node_by_ino(i as u64),
            None => Ok(None),
        }
    }

    pub fn replica_attrs(&self, n: &Node) -> Result<LocalAttrs> {
        Ok(self
            .conn
            .prepare_cached(
                "SELECT last_used, CASE WHEN mtime_md5 IS ?2 THEN mtime END, extra, trash_name \
                 FROM replica_items WHERE ino = ?1",
            )?
            .query_row(params![n.ino as i64, n.md5], |r| {
                Ok(LocalAttrs {
                    last_used: r.get(0)?,
                    mtime: r.get(1)?,
                    extra: r.get(2)?,
                    trash_name: r.get(3)?,
                })
            })
            .optional()?
            .unwrap_or_default())
    }

    /// `n` is the item with the content the date goes with.
    pub fn replica_set_attrs(&self, n: &Node, a: &LocalAttrs) -> Result<()> {
        self.conn.execute(
            "INSERT INTO replica_items (ino, last_used, mtime, mtime_md5, extra, trash_name) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT (ino) DO UPDATE SET last_used = excluded.last_used, mtime = excluded.mtime, \
               mtime_md5 = excluded.mtime_md5, extra = excluded.extra, trash_name = excluded.trash_name",
            params![n.ino as i64, a.last_used, a.mtime, n.md5, a.extra, a.trash_name],
        )?;
        Ok(())
    }

    /// The content of `ino` has just come on this computer.
    pub fn replica_arrived(&self, ino: u64) -> Result<()> {
        arrived(&self.conn, ino)?;
        list_held(&self.conn, "n.ino = ?1", ino as i64)
    }

    /// True for a conflict copy the user kept, until its content has come: it is their own version, saved on this computer,
    /// but a new file for the system, that has to download it.
    pub fn replica_copy_to_come(&self, ino: u64) -> Result<bool> {
        Ok(self
            .conn
            .prepare_cached(
                "SELECT EXISTS (SELECT 1 FROM conflicts WHERE copy_ino = ?1 AND resolution = 'keep_both') \
                   AND NOT EXISTS (SELECT 1 FROM replica_items WHERE ino = ?1)",
            )?
            .query_row(params![ino as i64], |r| r.get(0))?)
    }

    /// The system holds the contents of the files and folders `inos`, and no other: it listed them at `listed` (Unix seconds).
    /// What came since then may be missing from the list.
    pub fn replica_downloaded(&mut self, inos: &[u64], listed: f64) -> Result<()> {
        self.transaction(|tx| {
            tx.execute_batch(
                "CREATE TEMP TABLE IF NOT EXISTS replica_here (ino INTEGER PRIMARY KEY); \
                 DELETE FROM replica_here;",
            )?;
            {
                let mut st =
                    tx.prepare_cached("INSERT OR IGNORE INTO replica_here VALUES (?1)")?;
                for ino in inos {
                    st.execute(params![*ino as i64])?;
                }
            }
            tx.execute(
                "INSERT INTO replica_items (ino, arrived) \
                 SELECT ino, 0 FROM nodes WHERE kind = 'file' AND ino IN (SELECT ino FROM replica_here) \
                 ON CONFLICT (ino) DO UPDATE SET arrived = 0 WHERE arrived IS NULL",
                [],
            )?;
            tx.execute(
                "UPDATE replica_items SET arrived = NULL \
                 WHERE arrived <= ?1 AND ino NOT IN (SELECT ino FROM replica_here)",
                params![listed],
            )?;
            unlist_freed(tx)?;
            list_held(tx, "n.ino > ?1", 0)?;
            tell_again(tx)
        })
    }

    /// The system no longer holds, or is about to free, the contents of the files `inos`.
    pub fn replica_freed(&mut self, inos: &[u64]) -> Result<()> {
        self.transaction(|tx| {
            for ino in inos {
                tx.prepare_cached("UPDATE replica_items SET arrived = NULL WHERE ino = ?1")?
                    .execute(params![*ino as i64])?;
            }
            unlist_freed(tx)
        })
    }

    /// Last time the content of `ino` was of use here (0: not known). The system only tells what the user opens: a file
    /// that has just come would otherwise be the first one freed.
    pub fn replica_last_use(&self, ino: u64) -> Result<f64> {
        Ok(self
            .conn
            .prepare_cached(
                "SELECT max(coalesce(last_used, 0), coalesce(arrived, 0)) FROM replica_items WHERE ino = ?1",
            )?
            .query_row(params![ino as i64], |r| r.get(0))
            .optional()?
            .unwrap_or(0.0))
    }

    /// Takes `ino` out of the trash, into `parent_id` under `name`. Its deletion is cancelled when the server does not
    /// know it yet; otherwise the item is restored there, then moved if the server put it somewhere else.
    /// Returns false when the item was not in the trash.
    pub fn local_restore(&mut self, ino: u64, parent_id: &str, name: &str) -> Result<bool> {
        self.transaction(|tx| {
            let n = node(tx, ino)?;
            if !n.trashed {
                return Ok(false);
            }
            if n.is_tmp() || !n.remote.trashed {
                tx.execute(
                    "DELETE FROM ops WHERE ino = ?1 AND kind = 'trash' AND state != 'failed'",
                    params![ino as i64],
                )?;
                untrash_local(tx, ino)?;
                let here = node(tx, ino)?;
                // Moved or renamed before it was deleted: the deletion had replaced that op.
                if here.local_moved
                    || here.parent_id.as_deref() != Some(parent_id)
                    || here.name != name
                {
                    local_move(tx, ino, parent_id, name)?;
                }
                return Ok(true);
            }
            snapshot_base(tx, ino)?;
            let seq = bump_seq(tx)?;
            tx.execute(
                "UPDATE nodes SET l_trashed = 0, l_parent_id = ?2, l_name = nullif(?3, name), \
                 local_seq = ?4 WHERE ino = ?1",
                params![ino as i64, parent_id, name, seq],
            )?;
            enqueue_restore(tx, ino)?;
            // Waits for the restore (`ops::prepare`), then does nothing if the server restored it at the right place.
            local_move(tx, ino, parent_id, name)?;
            Ok(true)
        })
    }
}

fn arrived(conn: &rusqlite::Connection, ino: u64) -> Result<()> {
    conn.execute(
        "INSERT INTO replica_items (ino, arrived) VALUES (?1, ?2) \
         ON CONFLICT (ino) DO UPDATE SET arrived = excluded.arrived",
        params![ino as i64, now_f()],
    )?;
    Ok(())
}

/// Enters in the content cache the contents the system holds, among the rows `n` of `nodes` that meet `cond` (on `?1`). No
/// path: the files are the system's. One the service downloaded for itself keeps its own as long as it is the same content.
fn list_held(conn: &rusqlite::Connection, cond: &str, arg: i64) -> Result<()> {
    conn.prepare_cached(&format!(
        "INSERT INTO cache (id, rev, md5, size, path, last_access) \
         SELECT n.id, n.rev, n.md5, n.size, '', CAST(max(coalesce(i.last_used, 0), i.arrived) AS INTEGER) \
         FROM nodes n JOIN replica_items i ON i.ino = n.ino \
         WHERE {cond} AND i.arrived IS NOT NULL AND n.md5 IS NOT NULL \
           AND n.id NOT LIKE '{TMP_ID_PREFIX}%' \
         ON CONFLICT (id) DO UPDATE SET rev = excluded.rev, size = excluded.size, \
           path = CASE WHEN md5 = excluded.md5 THEN path ELSE '' END, md5 = excluded.md5, \
           last_access = excluded.last_access"
    ))?
    .execute(params![arg])?;
    Ok(())
}

/// The reverse of [`list_held`], for all of them.
fn unlist_freed(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    tx.execute(
        "DELETE FROM cache WHERE path = '' AND id NOT IN (SELECT n.id FROM nodes n \
           JOIN replica_items i ON i.ino = n.ino WHERE i.arrived IS NOT NULL)",
        [],
    )?;
    Ok(())
}

/// Enters in the log all that is in the folders the system holds (`replica_here`, and the root), and what it holds that is
/// gone: once, after an update of the service that tells more of an item, or when the anchor of the system was refused. The
/// system reads nothing again by itself, not even then.
fn tell_again(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let format = "SELECT value FROM meta WHERE key = 'replica_format'";
    let told: Option<String> = tx.query_row(format, [], |r| r.get(0)).optional()?;
    if told.as_deref() == Some(FORMAT) {
        return Ok(());
    }
    tx.execute(
        "INSERT OR REPLACE INTO replica_log (ino, gone) \
         SELECT ino, NULL FROM nodes WHERE vis_parent IN \
           (SELECT id FROM nodes WHERE ino = 1 OR ino IN (SELECT ino FROM replica_here)) \
         UNION ALL SELECT ino, unixepoch('subsec') FROM replica_here WHERE ino NOT IN (SELECT ino FROM nodes)",
        [],
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('replica_format', ?1)",
        params![FORMAT],
    )?;
    Ok(())
}

/// See [`Store::replica_save`].
fn save(
    tx: &rusqlite::Transaction<'_>,
    ino: u64,
    base: &str,
    c: &NewContent,
) -> Result<Option<String>> {
    let n = node(tx, ino)?;
    made_on(tx, &n, base)?;
    set_local_content(tx, ino, c.size, c.md5)?;
    arrived(tx, ino)?;
    let path = (c.place)(ino)?;
    let rev = (!n.is_tmp()).then_some(n.rev.as_str());
    enqueue_upload(tx, ino, rev, &path, c.md5, c.size)
}

/// The change about to be recorded for the file `n` was made on its content `base`.
fn made_on(tx: &rusqlite::Transaction<'_>, n: &Node, base: &str) -> Result<()> {
    if !n.is_tmp() && !n.local_content && base != content_version(n) {
        snapshot_base(tx, n.ino)?;
        tx.execute(
            "UPDATE nodes SET b_rev = ?2, b_md5 = ?3 WHERE ino = ?1",
            params![n.ino as i64, UNKNOWN_REV, base],
        )?;
    }
    Ok(())
}

/// See [`Store::replica_erase`].
fn erase(tx: &rusqlite::Transaction<'_>, ino: u64) -> Result<()> {
    tx.execute(
        "INSERT INTO replica_items (ino, erased) VALUES (?1, 1) \
         ON CONFLICT (ino) DO UPDATE SET erased = 1",
        params![ino as i64],
    )?;
    tx.execute(
        "WITH RECURSIVE d(id, ino) AS (SELECT id, ino FROM nodes WHERE ino = ?1 \
           UNION SELECT n.id, n.ino FROM d CROSS JOIN nodes n ON n.vis_parent = d.id) \
         INSERT OR REPLACE INTO replica_log (ino, gone) SELECT ino, NULL FROM d",
        params![ino as i64],
    )?;
    Ok(())
}

/// The file that gives way: see [`Store::replica_hold_deletion`].
fn given_way(conn: &rusqlite::Connection, parent_id: &str, name: &str) -> Result<Option<u64>> {
    let mut st = conn.prepare_cached(&format!(
        "SELECT n.ino, n.vis_name, CASE WHEN i.shown_for = n.vis_name THEN i.shown END \
         FROM ops o CROSS JOIN nodes n ON n.ino = o.ino CROSS JOIN replica_items i ON i.ino = n.ino \
         WHERE {HELD} AND i.erased = 1 AND n.kind = 'file' AND n.vis_parent = ?1 AND {}",
        deleted_sql("n")
    ))?;
    let mut rows = st.query(params![parent_id])?;
    while let Some(r) = rows.next()? {
        let (ino, own, shown): (i64, String, Option<String>) = (r.get(0)?, r.get(1)?, r.get(2)?);
        if same_nfc(shown.as_deref().unwrap_or(&local_name(&own)), name) {
            return Ok(Some(ino as u64));
        }
    }
    Ok(None)
}

/// See [`Store::replica_replace`].
fn replace(
    tx: &rusqlite::Transaction<'_>,
    ino: u64,
    parent_id: &str,
    name: &str,
    content: Option<&NewContent>,
) -> Result<Option<Vec<String>>> {
    let Some(old) = given_way(tx, parent_id, name)? else {
        return Ok(None);
    };
    let n = node(tx, old)?;
    tx.execute(
        "DELETE FROM ops WHERE ino = ?1 AND kind = 'trash' AND state = 'pending'",
        params![old as i64],
    )?;
    if n.is_tmp() {
        untrash_local(tx, old)?;
    } else if n.local_moved {
        // The deletion had replaced that op.
        local_move(tx, old, parent_id, &n.name)?;
    }
    // The system calls it by the name it showed, that may not be the one at Twake.
    tx.execute(
        "INSERT INTO replica_items (ino, shown, shown_in, shown_for) \
         SELECT ?1, shown, shown_in, shown_for FROM replica_items WHERE ino = ?2 \
         ON CONFLICT (ino) DO UPDATE SET shown = excluded.shown, shown_in = excluded.shown_in, \
           shown_for = excluded.shown_for",
        params![ino as i64, old as i64],
    )?;
    let to_send: bool = tx
        .prepare_cached("SELECT EXISTS (SELECT 1 FROM ops WHERE ino = ?1 AND kind = 'upload')")?
        .query_row(params![ino as i64], |r| r.get(0))?;
    let content = content.filter(|_| !to_send);
    let path = content.map(|c| (c.place)(ino)).transpose()?;
    let content = content
        .zip(path.as_deref())
        .map(|(c, path)| (path, c.md5, c.size));
    Ok(Some(replace_target(tx, ino, old, content)?))
}

/// True once [`Store::replica_init`] was called.
fn replicated(conn: &rusqlite::Connection) -> Result<bool> {
    Ok(conn
        .prepare_cached("SELECT EXISTS (SELECT 1 FROM meta WHERE key = 'replica_generation')")?
        .query_row([], |r| r.get(0))?)
}

/// True when the system's trash shows `id`, or the folder it is in. The feed of a shared drive only says that an item is
/// no longer there, whether it was moved away or deleted: its rows are in the trash only when this computer deleted them
/// ([`Store::adopt_trashed`]), and they stay, to be put back. Always false without a replicated file system.
pub(crate) fn in_system_trash(tx: &rusqlite::Transaction<'_>, id: &str) -> Result<bool> {
    if !replicated(tx)? {
        return Ok(false);
    }
    Ok(tx
        .prepare_cached(
            "WITH RECURSIVE up(parent_id) AS (SELECT parent_id FROM nodes WHERE id = ?1 \
               UNION SELECT n.parent_id FROM up JOIN nodes n ON n.id = up.parent_id) \
             SELECT EXISTS (SELECT 1 FROM up WHERE parent_id = ?2)",
        )?
        .query_row(params![id, TRASH_DIR_ID], |r| r.get(0))?)
}

/// Updates the list of the rows the system is not told about. A row that enters or leaves it is told about (as deleted,
/// or as new): its own columns may not have changed.
fn withhold(tx: &rusqlite::Transaction<'_>, since: i64) -> Result<()> {
    let now = format!(
        "SELECT a.ino FROM nodes a WHERE {} \
         UNION SELECT a.ino FROM nodes a \
           WHERE (a.local_seq > ?1 OR a.ino IN (SELECT ino FROM replica_withheld)) \
             AND a.vis_parent IS NOT NULL \
             AND NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id = a.vis_parent)",
        hidden_sql("a")
    );
    tx.execute_batch("CREATE TEMP TABLE IF NOT EXISTS replica_now (ino INTEGER PRIMARY KEY); DELETE FROM replica_now;")?;
    tx.execute(&format!("INSERT INTO replica_now {now}"), params![since])?;
    tx.execute(
        "INSERT OR REPLACE INTO replica_log (ino, gone) SELECT ino, NULL FROM ( \
           SELECT ino FROM replica_now EXCEPT SELECT ino FROM replica_withheld \
           UNION SELECT * FROM (SELECT ino FROM replica_withheld EXCEPT SELECT ino FROM replica_now))",
        [],
    )?;
    tx.execute("DELETE FROM replica_withheld", [])?;
    tx.execute(
        "INSERT INTO replica_withheld SELECT ino FROM replica_now",
        [],
    )?;
    Ok(())
}

/// Two items of a folder may have one name for the system, that ignores case and the form of the accents: all but one are
/// shown with a number, « A (2).txt ». Looks at the folders that hold a row changed since `since`: only such rows may get
/// another name, and the system is told about them anyway. An item keeps its number as long as it keeps its name and its
/// folder.
fn number_twins(tx: &rusqlite::Transaction<'_>, since: i64) -> Result<()> {
    struct Row {
        folder: i64,
        ino: i64,
        name: String,
        dir: bool,
        shown: Option<String>,
        /// `shown` was given for this name in this folder.
        kept: bool,
    }
    let rows: Vec<Row> = tx
        .prepare_cached(&format!(
            "SELECT p.ino, a.ino, a.vis_name, a.kind = 'directory', i.shown, \
               i.shown IS NOT NULL AND i.shown_in = p.ino AND i.shown_for = a.vis_name AS kept \
             FROM nodes p JOIN nodes a ON a.vis_parent = p.id \
               LEFT JOIN replica_items i ON i.ino = a.ino \
             WHERE p.id IN (SELECT vis_parent FROM nodes WHERE local_seq > ?1) \
               AND coalesce(a.l_trashed, a.trashed) = 0 AND NOT {} \
             ORDER BY p.ino, a.local_seq > ?1, kept DESC, a.ino",
            hidden_sql("a")
        ))?
        .query_map(params![since], |r| {
            Ok(Row {
                folder: r.get(0)?,
                ino: r.get(1)?,
                name: r.get(2)?,
                dir: r.get(3)?,
                shown: r.get(4)?,
                kept: r.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let show = |r: &Row, name: Option<&str>| -> Result<()> {
        tx.execute(
            "INSERT INTO replica_items (ino, shown, shown_in, shown_for) VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT (ino) DO UPDATE SET shown = excluded.shown, shown_in = excluded.shown_in, \
               shown_for = excluded.shown_for",
            params![r.ino, name, r.folder, r.name],
        )?;
        Ok(())
    };
    for folder in rows.chunk_by(|a, b| a.folder == b.folder) {
        let mut taken = HashSet::new();
        let mut late = Vec::new();
        for r in folder {
            let name = match &r.shown {
                Some(shown) if r.kept => shown.into(),
                _ => local_name(&r.name),
            };
            if !taken.insert(fold_key(&name)) {
                late.push(r);
            } else if r.shown.is_some() && !r.kept {
                show(r, None)?;
            }
        }
        for r in late {
            let mut name = local_name(&r.name).into_owned();
            let mut n = 1;
            while !taken.insert(fold_key(&name)) {
                n += 1;
                name = numbered(&r.name, n, r.dir);
            }
            show(r, Some(&name))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Share;
    use crate::store::tests::{dir, doc, file, file_md5, initial, page};

    /// `initial`: /Docs (d1) with a.txt (f1), and the trash.
    fn store() -> Store {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        s.replica_init().unwrap();
        s
    }

    fn apply(s: &mut Store, rows: &[String]) {
        pull(s, rows);
        s.replica_refresh().unwrap();
    }

    fn pull(s: &mut Store, rows: &[String]) {
        let last = 1000;
        s.apply_page(
            "personal",
            &page(&format!(
                r#"{{"last_seq":"{last}-a","pending":0,"results":[{}]}}"#,
                rows.join(",")
            )),
        )
        .unwrap();
    }

    fn gone(id: &str) -> String {
        format!(r#"{{"id":"{id}","seq":"9-a","deleted":true}}"#)
    }

    /// A file in the trash, as the server's feed gives it.
    fn trashed(id: &str, rev: &str, parent: &str, name: &str) -> String {
        file(id, rev, parent, name, "9-a").replace(r#""trashed":false"#, r#""trashed":true"#)
    }

    fn ino(s: &Store, id: &str) -> u64 {
        s.node_by_id(id).unwrap().unwrap().ino
    }

    /// Changes since `from`: (names of the updated items with their place, deleted numbers).
    fn since(s: &Store, from: &Anchor) -> (Vec<(String, Place)>, Vec<u64>, Anchor) {
        let c = s.replica_changes(from, 100).unwrap().expect("valid anchor");
        assert!(!c.more);
        (
            c.updated.into_iter().map(|(n, p)| (n.name, p)).collect(),
            c.deleted,
            c.anchor,
        )
    }

    fn names(s: &Store, place: Place) -> Vec<String> {
        s.replica_children(place, 0, 100)
            .unwrap()
            .into_iter()
            .map(|n| n.name)
            .collect()
    }

    #[test]
    fn a_folder_is_listed_page_by_page() {
        let mut s = store();
        let rows: Vec<String> = (0..5)
            .map(|i| {
                file(
                    &format!("p{i}"),
                    "1-a",
                    "d1",
                    &format!("{}.txt", 9 - i),
                    "9-a",
                )
            })
            .collect();
        apply(&mut s, &rows);
        let d1 = ino(&s, "d1");
        let mut seen = Vec::new();
        let mut after = 0;
        loop {
            let p = s.replica_children(Place::Folder(d1), after, 2).unwrap();
            let Some(last) = p.last() else { break };
            after = last.ino;
            seen.extend(p.into_iter().map(|n| n.name));
        }
        assert_eq!(seen, ["a.txt", "9.txt", "8.txt", "7.txt", "6.txt", "5.txt"]);
        assert_eq!(
            names(&s, Place::Folder(1)),
            ["Docs"],
            "no trash folder at the root"
        );
        assert!(matches!(
            s.replica_children(Place::Folder(ino(&s, "f1")), 0, 9),
            Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn changes_since_an_anchor() {
        let mut s = store();
        let t0 = s.replica_anchor().unwrap();
        assert_eq!(since(&s, &t0), (vec![], vec![], t0.clone()));
        let (d1, f1) = (ino(&s, "d1"), ino(&s, "f1"));
        apply(
            &mut s,
            &[
                file("f2", "1-a", "d1", "b.txt", "6-a"),
                dir("d1", "2-d", ROOT_DIR_ID, "Documents", "/Documents", "7-a"),
                gone("f1"),
            ],
        );
        let (updated, deleted, t1) = since(&s, &t0);
        assert_eq!(
            updated,
            [
                ("b.txt".into(), Place::Folder(d1)),
                ("Documents".into(), Place::Folder(1))
            ]
        );
        assert_eq!(deleted, [f1]);
        assert_eq!(since(&s, &t1).0, []);
        // Page by page, the same thing.
        let (mut at, mut seen) = (t0, 0);
        loop {
            let c = s.replica_changes(&at, 1).unwrap().unwrap();
            seen += c.updated.len() + c.deleted.len();
            at = c.anchor;
            if !c.more {
                break;
            }
        }
        assert_eq!((seen, at), (3, t1));
    }

    #[test]
    fn a_deletion_is_told_after_a_restart() {
        let tmp = std::env::temp_dir().join(format!("tdesk-replica-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let db = tmp.join("t.db");
        let (t0, f1) = {
            let mut s = Store::open(&db).unwrap();
            initial(&mut s);
            s.replica_init().unwrap();
            let (t0, f1) = (s.replica_anchor().unwrap(), ino(&s, "f1"));
            // The service is killed before the end of its cycle: `replica_refresh` is not called.
            s.apply_page(
                "personal",
                &page(&format!(
                    r#"{{"last_seq":"9-a","pending":0,"results":[{},{}]}}"#,
                    gone("f1"),
                    file("f2", "1-a", "d1", "b.txt", "8-a")
                )),
            )
            .unwrap();
            (t0, f1)
        };
        let mut s = Store::open(&db).unwrap();
        s.replica_init().unwrap();
        let (updated, deleted, _) = since(&s, &t0);
        assert_eq!(updated.len(), 1);
        assert_eq!(deleted, [f1]);
        drop(s);
        std::fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn an_old_or_foreign_anchor_has_expired() {
        let mut s = store();
        let (t0, f1) = (s.replica_anchor().unwrap(), ino(&s, "f1"));
        let other = store().replica_anchor().unwrap();
        assert!(s.replica_changes(&other, 9).unwrap().is_none());
        assert_eq!(t0.to_string().parse::<Anchor>().unwrap(), t0);
        assert!("x".parse::<Anchor>().is_err());
        apply(&mut s, &[gone("f1")]);
        assert_eq!(since(&s, &t0).1.len(), 1);
        // A month later, the deletion is forgotten.
        s.conn
            .execute(
                "UPDATE replica_log SET gone = 1.0 WHERE gone IS NOT NULL",
                [],
            )
            .unwrap();
        apply(&mut s, &[file("f2", "1-a", "d1", "b.txt", "6-a")]);
        assert!(s.replica_changes(&t0, 9).unwrap().is_none());
        let t1 = s.replica_anchor().unwrap();
        assert_eq!(since(&s, &t1).0, []);
        // The system is told again of the folders it holds, and that this file is gone.
        s.replica_downloaded(&[ino(&s, "d1"), f1], 0.0).unwrap();
        let (updated, deleted, _) = since(&s, &t1);
        assert_eq!(updated.len(), 2); // d1, f2
        assert_eq!(deleted, [f1]);
    }

    /// The service was updated, and tells more of an item.
    #[test]
    fn what_the_system_holds_is_told_again_in_another_format() {
        let mut s = store();
        apply(
            &mut s,
            &[
                dir(
                    "d2",
                    "1-a",
                    ROOT_DIR_ID,
                    "Never opened",
                    "/Never opened",
                    "5-a",
                ),
                file("f2", "1-a", "d2", "b.txt", "6-a"),
            ],
        );
        let (t0, held) = (s.replica_anchor().unwrap(), [ino(&s, "d1"), ino(&s, "f1")]);
        s.replica_downloaded(&held, 0.0).unwrap();
        assert_eq!(s.replica_anchor().unwrap(), t0, "nothing new to tell");
        s.meta_set("replica_format", "1").unwrap();
        s.replica_downloaded(&held, 0.0).unwrap();
        let (updated, deleted, t1) = since(&s, &t0);
        let mut updated: Vec<String> = updated.into_iter().map(|(name, _)| name).collect();
        updated.sort();
        assert_eq!(updated, ["Docs", "Never opened", "a.txt"]);
        assert_eq!(deleted, [] as [u64; 0]);
        s.replica_downloaded(&held, 0.0).unwrap();
        assert_eq!(s.replica_anchor().unwrap(), t1, "once");
    }

    /// A child told before its folder is not lost.
    #[test]
    fn an_item_waits_for_its_folder() {
        let mut s = store();
        let t0 = s.replica_anchor().unwrap();
        apply(&mut s, &[file("f9", "1-a", "d9", "tôt.txt", "6-a")]);
        let (updated, _, t1) = since(&s, &t0);
        assert_eq!(updated, []);
        apply(
            &mut s,
            &[dir("d9", "1-d", ROOT_DIR_ID, "Neuf", "/Neuf", "7-a")],
        );
        let d9 = ino(&s, "d9");
        let (mut updated, deleted, _) = since(&s, &t1);
        updated.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(
            updated,
            [
                ("Neuf".into(), Place::Folder(1)),
                ("tôt.txt".into(), Place::Folder(d9))
            ]
        );
        assert_eq!(deleted, [] as [u64; 0]);
    }

    /// The shortcut of a shared drive disappears when the drive itself is shown.
    #[test]
    fn a_row_hidden_afterwards_is_told_as_deleted() {
        let mut s = store();
        apply(
            &mut s,
            &[file("u1", "1-u", ROOT_DIR_ID, "Équipe.url", "6-a").replace(
                r#""md5sum""#,
                r#""mime":"application/internet-shortcut","md5sum""#,
            )],
        );
        assert_eq!(names(&s, Place::Folder(1)), ["Docs", "Équipe.url"]);
        let t0 = s.replica_anchor().unwrap();
        s.upsert_share(&Share {
            sharing_id: "s1".into(),
            kind: "drive".into(),
            root_id: "r1".into(),
            name: "Équipe".into(),
            read_only: false,
            owner: None,
            instance: None,
        })
        .unwrap();
        s.ensure_shared_drives_dir().unwrap();
        s.ensure_drive_root("s1", "r1", "Équipe").unwrap();
        s.replica_refresh().unwrap();
        let (_, deleted, _) = since(&s, &t0);
        assert_eq!(deleted, [ino(&s, "u1")]);
        assert!(!names(&s, Place::Folder(1)).contains(&"Équipe.url".to_owned()));
    }

    #[test]
    fn the_trash_shows_what_twake_has_in_its_own() {
        let mut s = store();
        let t0 = s.replica_anchor().unwrap();
        apply(
            &mut s,
            &[
                dir(
                    "d1",
                    "2-d",
                    TRASH_DIR_ID,
                    "Docs",
                    "/.cozy_trash/Docs",
                    "6-a",
                ),
                trashed("f1", "2-f", "d1", "a.txt"),
                trashed("f2", "1-f", TRASH_DIR_ID, "seul.txt"),
            ],
        );
        let d1 = ino(&s, "d1");
        assert_eq!(
            since(&s, &t0).0,
            [
                ("Docs".into(), Place::Trash),
                ("a.txt".into(), Place::Folder(d1)),
                ("seul.txt".into(), Place::Trash)
            ]
        );
        assert_eq!(names(&s, Place::Trash), ["Docs", "seul.txt"]);
        assert_eq!(names(&s, Place::Folder(d1)), ["a.txt"]);
        assert_eq!(names(&s, Place::Folder(1)), [] as [&str; 0]);
    }

    #[test]
    fn emptying_the_trash_erases_nothing_at_twake() {
        let mut s = store();
        apply(
            &mut s,
            &[
                dir(
                    "d1",
                    "2-d",
                    TRASH_DIR_ID,
                    "Docs",
                    "/.cozy_trash/Docs",
                    "6-a",
                ),
                trashed("f1", "2-f", "d1", "a.txt"),
            ],
        );
        let t0 = s.replica_anchor().unwrap();
        s.replica_erase(ino(&s, "d1")).unwrap();
        assert_eq!(names(&s, Place::Trash), [] as [&str; 0]);
        assert_eq!(s.pending_ops().unwrap(), 0, "nothing to send");
        // Told for what it holds too: the system forgets each of them.
        let (updated, deleted, t1) = since(&s, &t0);
        let both = vec![ino(&s, "d1"), ino(&s, "f1")];
        assert_eq!((updated, deleted), (vec![], both));
        // A change inside does not bring it back.
        apply(&mut s, &[trashed("f1", "3-f", "d1", "b.txt")]);
        let (updated, deleted, t1) = since(&s, &t1);
        assert_eq!((updated, deleted), (vec![], vec![ino(&s, "f1")]));
        // Restored from the web: it comes back, and goes to the trash again like any other.
        apply(
            &mut s,
            &[
                dir("d1", "3-d", ROOT_DIR_ID, "Docs", "/Docs", "7-a"),
                file("f1", "4-f", "d1", "b.txt", "8-a"),
            ],
        );
        assert_eq!(since(&s, &t1).0.len(), 2);
        apply(
            &mut s,
            &[dir(
                "d1",
                "4-d",
                TRASH_DIR_ID,
                "Docs",
                "/.cozy_trash/Docs",
                "9-a",
            )],
        );
        assert_eq!(names(&s, Place::Trash), ["Docs"]);
    }

    #[test]
    fn deleted_here_then_put_back() {
        let mut s = store();
        let (d1, f1) = (ino(&s, "d1"), ino(&s, "f1"));
        // Before the server knows: nothing is left to send.
        s.local_trash(f1, 1.5, true).unwrap();
        assert_eq!(names(&s, Place::Trash), ["a.txt"]);
        assert_eq!(names(&s, Place::Folder(d1)), [] as [&str; 0]);
        assert!(s.local_restore(f1, "d1", "a.txt").unwrap());
        assert!(
            !s.local_restore(f1, "d1", "a.txt").unwrap(),
            "no longer in the trash"
        );
        assert_eq!(names(&s, Place::Folder(d1)), ["a.txt"]);
        assert_eq!(s.pending_ops().unwrap(), 0);
        assert!(s.node_by_ino(f1).unwrap().unwrap().base.is_none(), "clean");
        // Somewhere else: a plain move.
        s.local_trash(f1, 1.5, true).unwrap();
        s.local_restore(f1, ROOT_DIR_ID, "c.txt").unwrap();
        assert_eq!(names(&s, Place::Folder(1)), ["Docs", "c.txt"]);
        let kinds: Vec<String> = s.ops(true).unwrap().into_iter().map(|o| o.kind).collect();
        assert_eq!(kinds, ["move"]);
    }

    #[test]
    fn put_back_once_in_the_twake_trash() {
        let mut s = store();
        let (d1, f1) = (ino(&s, "d1"), ino(&s, "f1"));
        apply(&mut s, &[trashed("f1", "2-f", TRASH_DIR_ID, "a.txt")]);
        s.local_restore(f1, "d1", "a.txt").unwrap();
        let n = s.node_by_ino(f1).unwrap().unwrap();
        assert_eq!(s.replica_place(&n).unwrap(), Some(Place::Folder(d1)));
        assert_eq!(names(&s, Place::Trash), [] as [&str; 0]);
        let kinds: Vec<String> = s.ops(true).unwrap().into_iter().map(|o| o.kind).collect();
        assert_eq!(kinds, ["restore", "move"]);
        // The server's answer, at the same place: only the move is left, with nothing to do.
        s.adopt_remote(
            f1,
            &doc(r#"{"_id":"f1","_rev":"3-f","type":"file","name":"a.txt","dir_id":"d1","size":"3","md5sum":"x"}"#),
        )
        .unwrap();
        let n = s.node_by_ino(f1).unwrap().unwrap();
        assert!(!n.local_moved && n.local_trashed.is_none());
    }

    /// Never sent, then deleted: created, then trashed at Twake; put back, the creation is all that is left.
    #[test]
    fn a_new_file_goes_through_the_trash_too() {
        let mut s = store();
        let n = s.create_local_file("d1", "neuf.txt").unwrap();
        s.set_local_content(n.ino, 3, "m").unwrap();
        s.enqueue_upload(n.ino, None, "/p/1", "m", 3).unwrap();
        s.local_trash(n.ino, 1.5, true).unwrap();
        assert_eq!(names(&s, Place::Trash), ["neuf.txt"]);
        s.local_restore(n.ino, "d1", "neuf.txt").unwrap();
        assert_eq!(
            names(&s, Place::Folder(ino(&s, "d1"))),
            ["a.txt", "neuf.txt"]
        );
        let kinds: Vec<String> = s.ops(true).unwrap().into_iter().map(|o| o.kind).collect();
        assert_eq!(kinds, ["upload"]);
    }

    /// The system showed content "x"; the server version "y" arrived since; the user saved "z" over "x".
    #[test]
    fn an_edit_of_an_older_version_makes_a_conflict_copy() {
        let mut s = store();
        let f1 = ino(&s, "f1");
        let save = |s: &mut Store, md5: &str, base: &str| {
            let place = |ino: u64| Ok(format!("/p/{ino}-{md5}"));
            let c = NewContent {
                md5,
                size: 4,
                place: &place,
            };
            s.replica_save(f1, base, &c).unwrap()
        };
        apply(&mut s, &[file_md5("f1", "2-f", "d1", "a.txt", "6-a", "y")]);
        assert_eq!(save(&mut s, "z", "x"), None);
        let (st, _) = s.plan("Alice").unwrap();
        assert_eq!(st.content_conflicts, 1);
        let n = s.node_by_ino(f1).unwrap().unwrap();
        assert_eq!(
            n.md5.as_deref(),
            Some("y"),
            "the server version keeps the name"
        );
        let copy = names(&s, Place::Folder(ino(&s, "d1")));
        assert!(
            copy.iter().any(|n| n.contains("(conflit Alice")),
            "{copy:?}"
        );
        // On the version the store has: a plain edit. Saved again before it is sent: one content to send, the last.
        assert_eq!(save(&mut s, "w", "y"), None);
        let replaced = format!("/p/{f1}-w");
        assert_eq!(save(&mut s, "v", "w"), Some(replaced));
        assert_eq!(s.plan("Alice").unwrap().0.content_conflicts, 0);
        let op = s.pending_upload(f1).unwrap().unwrap();
        assert_eq!((op.base_rev.as_deref(), &*op.md5), (Some("2-f"), "v"));
    }

    /// The folder went away (deleted elsewhere) since the caller looked at it.
    #[test]
    fn nothing_is_created_in_a_folder_that_is_gone() {
        let mut s = store();
        assert!(matches!(
            s.replica_create("d9", "n", "", None, false),
            Err(Error::NotFound(_))
        ));
        assert_eq!(s.pending_ops().unwrap(), 0);
    }

    /// Names the system shows in `place`, by number of the item.
    fn shown(s: &Store, place: Place) -> Vec<String> {
        let rows = s.replica_children(place, 0, 100).unwrap();
        rows.iter()
            .map(|n| s.replica_name(n.ino, &n.name).unwrap())
            .collect()
    }

    /// « a.txt » and « A.txt »: two files at Twake, one name for the system (ADR 020 § 6).
    #[test]
    fn a_name_the_system_takes_for_another_gets_a_number() {
        let mut s = Store::open_in_memory().unwrap();
        initial(&mut s);
        let docs = Place::Folder(ino(&s, "d1"));
        pull(
            &mut s,
            &[
                file("f2", "1-a", "d1", "A.txt", "6-a"),
                file("f3", "1-a", "d1", "A (2).txt", "6-a"),
                dir("d2", "1-d", "d1", "A.TXT", "/Docs/A.TXT", "6-a"),
                file("f4", "1-a", "d1", "e\u{301}/.txt", "6-a"),
                file("f5", "1-a", "d1", "É\u{2215}.txt", "6-a"),
            ],
        );
        let first = [
            "a.txt",
            "A (3).txt",
            "A (2).txt", // its own
            "A.TXT (2)",
            "e\u{301}\u{2215}.txt",
            "É\u{2215} (2).txt",
        ];
        s.replica_init().unwrap();
        assert_eq!(shown(&s, docs), first);
        assert_eq!(names(&s, docs)[1], "A.txt", "nothing changes at Twake");
        assert_eq!(s.pending_ops().unwrap(), 0);
        let child = |s: &Store, name: &str| s.replica_child("d1", name).unwrap().map(|n| n.id);
        assert_eq!(child(&s, "a.txt").as_deref(), Some("f1"));
        assert_eq!(child(&s, "A (3).txt").as_deref(), Some("f2"));
        assert_eq!(child(&s, "E\u{301}\u{2215} (2).txt").as_deref(), Some("f5"));
        assert_eq!(child(&s, "A.txt"), None, "shown under another name");
        // The first one goes, for another name in use: each of the others keeps the name it is shown under.
        let t = s.replica_anchor().unwrap();
        apply(
            &mut s,
            &[file("f1", "2-a", "d1", "E\u{301}\u{2215}.TXT", "7-a")],
        );
        assert_eq!(shown(&s, docs)[0], "E\u{301}\u{2215} (3).TXT");
        assert_eq!(shown(&s, docs)[1..], first[1..]);
        assert_eq!(since(&s, &t).0.len(), 1, "nothing else is told");
        // Moved, or renamed: its own name, unless it is taken there too.
        apply(
            &mut s,
            &[
                file("f2", "2-a", ROOT_DIR_ID, "A.txt", "8-a"),
                file("f5", "2-a", "d1", "a (2).TXT", "8-a"),
            ],
        );
        assert_eq!(shown(&s, Place::Folder(1)), ["Docs", "A.txt"]);
        assert_eq!(shown(&s, docs)[4], "a (2) (2).TXT");
        assert_eq!(child(&s, "A (3).txt"), None);
    }

    /// An item that comes back finds its number, unless the name is in use now.
    #[test]
    fn a_number_is_kept_but_takes_no_name_in_use() {
        let mut s = store();
        let docs = Place::Folder(ino(&s, "d1"));
        let twin = |rev: &str| file("f2", rev, "d1", "A.txt", "6-a");
        apply(&mut s, &[twin("1-a")]);
        apply(&mut s, &[trashed("f2", "2-a", TRASH_DIR_ID, "A.txt")]);
        apply(&mut s, &[twin("3-a")]);
        assert_eq!(shown(&s, docs), ["a.txt", "A (2).txt"]);
        apply(&mut s, &[trashed("f2", "4-a", TRASH_DIR_ID, "A.txt")]);
        apply(&mut s, &[file("f3", "1-a", "d1", "a (2).txt", "7-a")]);
        let t = s.replica_anchor().unwrap();
        apply(&mut s, &[twin("5-a")]);
        assert_eq!(shown(&s, docs), ["a.txt", "A (3).txt", "a (2).txt"]);
        assert_eq!(since(&s, &t).0.len(), 1, "nothing else is told");
        // Edited while another item takes the name it is shown under.
        apply(
            &mut s,
            &[twin("6-a"), file("f1", "2-a", "d1", "a (3).txt", "8-a")],
        );
        assert_eq!(shown(&s, docs)[..2], ["a (3) (2).txt", "A (3).txt"]);
    }

    #[test]
    fn what_only_this_computer_knows() {
        let mut s = store();
        let f1 = ino(&s, "f1");
        let n = s.node_by_ino(f1).unwrap().unwrap();
        assert_eq!(s.replica_attrs(&n).unwrap(), LocalAttrs::default());
        let a = LocalAttrs {
            last_used: Some(12.5),
            mtime: Some(1000.25),
            extra: Some(r#"{"tags":"AQI="}"#.into()),
            trash_name: None,
        };
        s.replica_set_attrs(&n, &a).unwrap();
        assert_eq!(s.replica_attrs(&n).unwrap(), a);
        assert_eq!(s.pending_ops().unwrap(), 0, "never sent");
        assert_eq!(s.replica_last_use(f1).unwrap(), 12.5);
        assert_eq!(s.replica_last_use(ino(&s, "d1")).unwrap(), 0.0);
        let before = now_f();
        s.replica_arrived(f1).unwrap();
        assert!(s.replica_last_use(f1).unwrap() >= before);
        assert_eq!(
            s.replica_attrs(&n).unwrap(),
            a,
            "not shown as opened by the user"
        );
        // The date goes with the content it was given for.
        apply(
            &mut s,
            &[file_md5("f1", "2-b", "d1", "a.txt", "6-a", "other")],
        );
        let n = s.node_by_ino(f1).unwrap().unwrap();
        let b = s.replica_attrs(&n).unwrap();
        assert_eq!(
            (b.mtime, b.last_used, b.extra),
            (None, a.last_used, a.extra)
        );
    }

    /// The service sometimes downloads a content for itself, that the system holds too.
    #[test]
    fn a_file_of_the_cache_goes_with_its_content() {
        let mut s = store();
        let n = s.node_by_id("f1").unwrap().unwrap();
        s.cache_put(&crate::store::CacheEntry {
            id: n.id,
            rev: n.rev,
            md5: n.md5.unwrap(),
            size: n.size,
            path: "/cache/f1".into(),
        })
        .unwrap();
        s.replica_arrived(n.ino).unwrap();
        let path = |s: &Store| s.cache_get("f1").unwrap().unwrap().path;
        assert_eq!(path(&s), "/cache/f1");
        apply(
            &mut s,
            &[file_md5("f1", "2-b", "d1", "a.txt", "6-a", "other")],
        );
        assert_eq!(path(&s), "");
    }

    #[test]
    fn an_item_is_found_by_the_identifier_it_was_created_for() {
        let mut s = store();
        let create = |s: &mut Store, name| {
            s.replica_create("d1", name, "tpl-1", None, false)
                .unwrap()
                .0
        };
        let a = create(&mut s, "A");
        assert_eq!(s.replica_created_for("tpl-1").unwrap().unwrap().ino, a);
        assert!(s.replica_created_for("tpl-2").unwrap().is_none());
        // Given again for another item: the last one.
        let b = create(&mut s, "B");
        assert_eq!(s.replica_created_for("tpl-1").unwrap().unwrap().ino, b);
        s.local_trash(b, 0.0, false).unwrap();
        assert!(s.replica_created_for("tpl-1").unwrap().is_none());
    }
}
