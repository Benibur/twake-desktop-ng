//! Name search over the local tree (`search.names`, the launcher of the Electron UI).
//!
//! The launcher completes as the user types: every keystroke is a query over the names of the
//! whole Drive (100 000 items on the `large` data set), offline included. SQLite has no
//! accent-insensitive matching and a `LIKE '%x%'` scan of `nodes` costs a full table read per
//! keystroke, so the names are kept **in memory**, folded once ([`fold`]: NFD, combining marks
//! removed, lowercase, a few ligatures expanded), with the parent of each row. A query is then
//! a substring scan of the folded names (a few milliseconds for 100 000 names) followed by a
//! visibility check of the matches (ancestors walked in memory: nothing in the trash, nothing
//! hidden from the mount).
//!
//! The index is shared by every connection of the process and refreshed **incrementally**
//! before each query: rows written since the last refresh (`local_seq`, bumped by every write
//! to a node) are folded again; a deletion (fewer rows than indexed) rebuilds it. No schema
//! change: the database stays readable by older versions and by the Windows VFS, which shares
//! this module (`twake_core::search`).
//!
//! Relevance only ([`Hit::score`], 0 to 1000): the UI adds its own usage history (frequency and
//! recency of what the user opened) on top.

use crate::store::{Store, hidden_sql};
use crate::{ROOT_DIR_ID, Result, TRASH_DIR_ID};
use memchr::memmem::Finder;
use rusqlite::params;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use unicode_normalization::UnicodeNormalization;
use unicode_normalization::char::is_combining_mark;

/// Folded form of a name or a query: canonical decomposition, combining marks (accents)
/// removed, lowercase, `œ æ ß ø ł đ` and typographic apostrophes/dashes mapped to plain
/// letters. "Été", "ete" (NFC or NFD) and "ÉTÉ" all fold to "ete".
pub fn fold(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.nfd() {
        if is_combining_mark(c) {
            continue;
        }
        match c {
            'œ' | 'Œ' => out.push_str("oe"),
            'æ' | 'Æ' => out.push_str("ae"),
            'ß' | 'ẞ' => out.push_str("ss"),
            'ø' | 'Ø' => out.push('o'),
            'ł' | 'Ł' => out.push('l'),
            'đ' | 'Đ' => out.push('d'),
            '\u{2018}' | '\u{2019}' | '\u{02BC}' => out.push('\''),
            '\u{2010}'..='\u{2015}' => out.push('-'),
            '\u{00A0}' | '\u{202F}' => out.push(' '),
            c => out.extend(c.to_lowercase()),
        }
    }
    out
}

/// One indexed row (every row of `nodes`, trashed and hidden ones included: visibility is
/// decided at query time, so that moving a folder to the trash needs no update of its
/// descendants).
struct Entry {
    ino: u64,
    /// Index of the parent entry in `entries` (`NONE`: root or unknown parent).
    parent: u32,
    folded: Box<str>,
    dir: bool,
    /// Trashed, the trash itself, or hidden from the mount (`hidden_sql`).
    gone: bool,
    root: bool,
    mtime: i64,
}

const NONE: u32 = u32::MAX;

#[derive(Default)]
struct NameIndex {
    entries: Vec<Entry>,
    by_ino: HashMap<u64, u32>,
    /// Highest `local_seq` folded in.
    seq: i64,
}

/// Indexes of the databases opened by this process (one per data directory).
static INDEXES: Mutex<Vec<(String, Arc<Mutex<NameIndex>>)>> = Mutex::new(Vec::new());

/// A match of [`Store::search_names`].
#[derive(Debug, Clone, PartialEq)]
pub struct Hit {
    pub ino: u64,
    /// Relevance, 0 to 1000 (exact name 1000, name prefix 900, word start 750, substring
    /// 600, all words in the name 400+, some words in a parent folder's name 250+), minus a
    /// small penalty for longer names and deeper items.
    pub score: u32,
}

/// Result of [`Store::search_names`].
#[derive(Debug, Default)]
pub struct SearchResult {
    pub hits: Vec<Hit>,
    /// Visible matches in total (the hits are the best `limit` of them).
    pub total: usize,
    /// Indexed rows.
    pub indexed: usize,
    /// The index was (re)built for this query (first query, or a deletion since the last).
    pub rebuilt: bool,
}

/// Restriction of a search.
#[derive(Debug, Clone, Default)]
pub struct SearchScope {
    /// Only the direct children of this directory (browsing in the launcher, `/`).
    pub dir_ino: Option<u64>,
    /// Only files (`Some(false)`) or only directories (`Some(true)`).
    pub dirs: Option<bool>,
}

fn row_sql() -> String {
    format!(
        "SELECT a.ino, a.id, a.vis_parent, a.vis_name, a.kind = 'directory', \
           coalesce(a.l_trashed, a.trashed) != 0 OR a.id = '{TRASH_DIR_ID}' OR {} , \
           coalesce(a.l_mtime, a.mtime), a.local_seq \
         FROM nodes a",
        hidden_sql("a")
    )
}

type Row = (u64, String, Option<String>, String, bool, bool, i64, i64);

fn read_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    Ok((
        r.get::<_, i64>(0)? as u64,
        r.get(1)?,
        r.get(2)?,
        r.get(3)?,
        r.get(4)?,
        r.get(5)?,
        r.get(6)?,
        r.get(7)?,
    ))
}

impl NameIndex {
    fn build(store: &Store) -> Result<Self> {
        let mut st = store.conn.prepare(&row_sql())?;
        let rows = st.query_map([], read_row)?;
        let mut idx = NameIndex::default();
        let mut by_id: HashMap<String, u32> = HashMap::new();
        let mut parents: Vec<Option<String>> = Vec::new();
        for r in rows {
            let (ino, id, parent, name, dir, gone, mtime, seq) = r?;
            let i = idx.entries.len() as u32;
            idx.seq = idx.seq.max(seq);
            idx.by_ino.insert(ino, i);
            idx.entries.push(Entry {
                ino,
                parent: NONE,
                folded: fold(&name).into_boxed_str(),
                dir,
                gone,
                root: id == ROOT_DIR_ID,
                mtime,
            });
            by_id.insert(id, i);
            parents.push(parent);
        }
        for (e, p) in idx.entries.iter_mut().zip(parents) {
            e.parent = p.and_then(|p| by_id.get(&p).copied()).unwrap_or(NONE);
        }
        Ok(idx)
    }

    /// Folds in the rows written since the last refresh. Returns false when the index must be
    /// rebuilt (rows were deleted, or a parent is unknown).
    fn refresh(&mut self, store: &Store, count: usize, max_seq: i64) -> Result<bool> {
        if max_seq > self.seq {
            let sql = format!("{} WHERE a.local_seq > ?1", row_sql());
            let mut st = store.conn.prepare_cached(&sql)?;
            let rows: Vec<Row> = st
                .query_map(params![self.seq], read_row)?
                .collect::<rusqlite::Result<_>>()?;
            let mut pending = Vec::with_capacity(rows.len());
            for (ino, id, parent, name, dir, gone, mtime, _) in rows {
                let entry = Entry {
                    ino,
                    parent: NONE,
                    folded: fold(&name).into_boxed_str(),
                    dir,
                    gone,
                    root: id == ROOT_DIR_ID,
                    mtime,
                };
                let i = match self.by_ino.get(&ino) {
                    Some(&i) => {
                        self.entries[i as usize] = entry;
                        i
                    }
                    None => {
                        let i = self.entries.len() as u32;
                        self.entries.push(entry);
                        self.by_ino.insert(ino, i);
                        i
                    }
                };
                pending.push((i, parent));
            }
            let mut ino_of = store
                .conn
                .prepare_cached("SELECT ino FROM nodes WHERE id = ?1")?;
            for (i, parent) in pending {
                let Some(p) = parent else { continue };
                let pino: Option<i64> = rusqlite::OptionalExtension::optional(
                    ino_of.query_row(params![p], |r| r.get(0)),
                )?;
                match pino.and_then(|x| self.by_ino.get(&(x as u64)).copied()) {
                    Some(pi) => self.entries[i as usize].parent = pi,
                    None => return Ok(false),
                }
            }
            self.seq = max_seq;
        }
        Ok(self.entries.len() == count)
    }

    /// Is entry `i` shown in the mount (every ancestor up to the root present and visible)?
    /// Also gives its depth (root children: 1).
    fn visible(&self, mut i: u32) -> Option<u32> {
        let mut depth = 0;
        loop {
            let e = &self.entries[i as usize];
            if e.root {
                return (depth > 0).then_some(depth);
            }
            if e.gone || e.parent == NONE || depth > 4096 {
                return None;
            }
            depth += 1;
            i = e.parent;
        }
    }

    /// Bit `k` set when word `k` of the query appears in the name of directory `d` or of one
    /// of its ancestors (memoized per directory: 95 000 files share 5 000 folders).
    fn ancestor_mask(&self, d: u32, q: &Query, memo: &mut HashMap<u32, u32>) -> u32 {
        let mut chain = Vec::new();
        let mut cur = d;
        let mut mask = 0;
        while cur != NONE && chain.len() < 4096 {
            if let Some(&m) = memo.get(&cur) {
                mask = m;
                break;
            }
            let e = &self.entries[cur as usize];
            if e.root {
                break;
            }
            chain.push(cur);
            cur = e.parent;
        }
        for &c in chain.iter().rev() {
            let name = self.entries[c as usize].folded.as_bytes();
            for (k, f) in q.tokens.iter().enumerate() {
                if f.find(name).is_some() {
                    mask |= 1 << k.min(31);
                }
            }
            memo.insert(c, mask);
        }
        mask
    }
}

/// A folded query, with its substring finders built once (`memchr::memmem`: a new searcher
/// per name would cost more than the comparison itself on 100 000 names).
pub(crate) struct Query {
    phrase: String,
    finder: Finder<'static>,
    tokens: Vec<Finder<'static>>,
}

impl Query {
    pub(crate) fn new(raw: &str) -> Self {
        let phrase = fold(raw).split_whitespace().collect::<Vec<_>>().join(" ");
        let tokens = phrase
            .split(' ')
            .filter(|t| !t.is_empty())
            .take(32)
            .map(|t| Finder::new(t).into_owned())
            .collect();
        Query {
            finder: Finder::new(phrase.as_bytes()).into_owned(),
            phrase,
            tokens,
        }
    }
}

/// Kind of the best occurrence of `f` in `name`: 3 at the start, 2 at the start of a word
/// (after a non-alphanumeric character), 1 elsewhere, None when absent.
fn occurrence(name: &str, f: &Finder<'_>) -> Option<u32> {
    let first = f.find(name.as_bytes())?;
    if first == 0 {
        return Some(3);
    }
    let boundary = |p: usize| {
        !name[..p]
            .chars()
            .next_back()
            .is_some_and(char::is_alphanumeric)
    };
    if boundary(first) || f.find_iter(name.as_bytes()).skip(1).any(boundary) {
        Some(2)
    } else {
        Some(1)
    }
}

/// Relevance of a folded `name` for query `q`, None when it does not match. `in_parents(k)`
/// tells whether word `k` appears in the name of a parent folder (only asked when the name
/// lacks it).
pub(crate) fn relevance(
    name: &str,
    q: &Query,
    mut in_parents: impl FnMut(usize) -> bool,
) -> Option<u32> {
    if q.phrase.is_empty() {
        return Some(500);
    }
    let base = match occurrence(name, &q.finder) {
        Some(kind) => {
            let stem = match name.rfind('.') {
                Some(p) if p > 0 => &name[..p],
                _ => name,
            };
            if name == q.phrase || stem == q.phrase {
                return Some(1000);
            }
            [0, 600, 750, 900][kind as usize]
        }
        None if q.tokens.len() > 1 => {
            let (mut points, mut in_name) = (0, 0);
            for (k, f) in q.tokens.iter().enumerate() {
                match occurrence(name, f) {
                    Some(kind) => {
                        points += kind;
                        in_name += 1;
                    }
                    None if in_parents(k) => {}
                    None => return None,
                }
            }
            if in_name == 0 {
                return None;
            }
            let avg = points * 20 / q.tokens.len() as u32;
            if in_name == q.tokens.len() {
                400 + avg
            } else {
                250 + avg
            }
        }
        None => return None,
    };
    let extra = name
        .chars()
        .count()
        .saturating_sub(q.phrase.chars().count()) as u32;
    Some(base - extra.min(40))
}

impl Store {
    fn index_key(&self) -> Option<String> {
        self.conn
            .path()
            .filter(|p| !p.is_empty())
            .map(str::to_owned)
    }

    /// Best `limit` visible items whose name matches `query` (see the module documentation),
    /// best first. An empty query lists everything in scope (with `dir_ino`: the folder's
    /// children, folders first, then by name).
    pub fn search_names(
        &self,
        query: &str,
        scope: &SearchScope,
        limit: usize,
    ) -> Result<SearchResult> {
        self.with_name_index(|idx, rebuilt| search_in(idx, rebuilt, query, scope, limit))?
    }

    /// Runs `f` on the shared name index, refreshed first (`rebuilt`: built for this call).
    fn with_name_index<R>(&self, f: impl FnOnce(&NameIndex, bool) -> R) -> Result<R> {
        // Two statements: `max` alone is answered from the `local_seq` index.
        let max_seq: i64 = self
            .conn
            .prepare_cached("SELECT coalesce(max(local_seq), 0) FROM nodes")?
            .query_row([], |r| r.get(0))?;
        let count: i64 = self
            .conn
            .prepare_cached("SELECT count(*) FROM nodes")?
            .query_row([], |r| r.get(0))?;
        let shared = match self.index_key() {
            Some(key) => {
                let mut all = INDEXES.lock().unwrap_or_else(|e| e.into_inner());
                match all.iter().find(|(k, _)| *k == key) {
                    Some((_, i)) => Some(i.clone()),
                    None => {
                        let i = Arc::new(Mutex::new(NameIndex {
                            seq: -1,
                            ..Default::default()
                        }));
                        all.push((key, i.clone()));
                        Some(i)
                    }
                }
            }
            None => None,
        };
        let mut local;
        let mut guard;
        let mut rebuilt = false;
        let idx: &mut NameIndex = match &shared {
            Some(s) => {
                guard = s.lock().unwrap_or_else(|e| e.into_inner());
                if guard.seq < 0 || !guard.refresh(self, count as usize, max_seq)? {
                    *guard = NameIndex::build(self)?;
                    rebuilt = true;
                }
                &mut guard
            }
            None => {
                // In-memory database (tests): no shared index.
                local = NameIndex::build(self)?;
                rebuilt = true;
                &mut local
            }
        };
        Ok(f(idx, rebuilt))
    }

    /// For each of `inos`: `None` when the item is not shown in the mount (trashed, in the
    /// trash, hidden, or under such a folder, or unknown), else its visible ancestors, nearest
    /// first, root excluded. Used to filter the hits of the content index (`twake-index`),
    /// which knows nothing of the tree.
    pub fn visible_ancestors(&self, inos: &[u64]) -> Result<Vec<Option<Vec<u64>>>> {
        self.with_name_index(|idx, _| {
            inos.iter()
                .map(|ino| {
                    let i = *idx.by_ino.get(ino)?;
                    idx.visible(i)?;
                    let mut out = Vec::new();
                    let mut p = idx.entries[i as usize].parent;
                    while p != NONE && !idx.entries[p as usize].root && out.len() < 4096 {
                        out.push(idx.entries[p as usize].ino);
                        p = idx.entries[p as usize].parent;
                    }
                    Some(out)
                })
                .collect()
        })
    }
}

fn search_in(
    idx: &NameIndex,
    rebuilt: bool,
    query: &str,
    scope: &SearchScope,
    limit: usize,
) -> Result<SearchResult> {
    {
        let q = Query::new(query);
        let mut memo = HashMap::new();
        let dir = match scope.dir_ino {
            Some(ino) => Some(
                *idx.by_ino
                    .get(&ino)
                    .ok_or_else(|| crate::Error::NotFound(format!("inode {ino}")))?,
            ),
            None => None,
        };
        // (score, newer first, name) for the ordering; ino last.
        let mut found: Vec<(u32, i64, u32)> = Vec::new();
        for (i, e) in idx.entries.iter().enumerate() {
            let i = i as u32;
            if e.gone || e.root {
                continue;
            }
            if let Some(d) = dir
                && e.parent != d
            {
                continue;
            }
            if scope.dirs.is_some_and(|want| want != e.dir) {
                continue;
            }
            let Some(score) = relevance(&e.folded, &q, |k| {
                dir.is_none() && idx.ancestor_mask(e.parent, &q, &mut memo) & (1 << k.min(31)) != 0
            }) else {
                continue;
            };
            let Some(depth) = idx.visible(i) else {
                continue;
            };
            let score = if dir.is_some() {
                score
            } else {
                score.saturating_sub((depth.saturating_sub(1) * 2).min(10))
            };
            found.push((score, e.mtime, i));
        }
        let total = found.len();
        let browse = dir.is_some() && q.phrase.is_empty();
        let order = |a: &(u32, i64, u32), b: &(u32, i64, u32)| {
            let (ea, eb) = (&idx.entries[a.2 as usize], &idx.entries[b.2 as usize]);
            if browse {
                eb.dir.cmp(&ea.dir).then_with(|| ea.folded.cmp(&eb.folded))
            } else {
                b.0.cmp(&a.0)
                    .then(b.1.cmp(&a.1))
                    .then_with(|| ea.folded.len().cmp(&eb.folded.len()))
                    .then_with(|| ea.folded.cmp(&eb.folded))
            }
        };
        if found.len() > limit && limit > 0 {
            found.select_nth_unstable_by(limit - 1, order);
            found.truncate(limit);
        }
        found.sort_by(order);
        found.truncate(limit);
        Ok(SearchResult {
            hits: found
                .into_iter()
                .map(|(score, _, i)| Hit {
                    ino: idx.entries[i as usize].ino,
                    score,
                })
                .collect(),
            total,
            indexed: idx.entries.len(),
            rebuilt,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_accents_case_and_forms() {
        assert_eq!(fold("Été"), "ete");
        assert_eq!(fold("E\u{301}te\u{301}"), "ete"); // NFD, as sent by a Mac
        assert_eq!(fold("ÉTÉ"), "ete");
        assert_eq!(fold("Œuvre Straße"), "oeuvre strasse");
        assert_eq!(fold("L\u{2019}été"), "l'ete");
        assert_eq!(fold("Ελληνικά"), "ελληνικα");
        assert_eq!(fold("日本語"), "日本語");
    }

    #[test]
    fn ranks_exact_prefix_word_substring() {
        let r = |name: &str, q: &str| relevance(name, &Query::new(q), |_| false);
        assert_eq!(r("budget 2027.xlsx", "budget 2027"), Some(1000));
        assert!(r("budget 2027.xlsx", "bud").unwrap() > r("revue budgetaire.pptx", "bud").unwrap());
        assert!(r("revue budgetaire.pptx", "bud").unwrap() > r("rebudget.txt", "bud").unwrap());
        assert_eq!(r("plan.docx", "xyz"), None);
        // Words in any order, one of them in a parent folder's name.
        assert!(r("budget 2027.xlsx", "2027 budget").is_some());
        let q = Query::new("Lancement budget");
        assert!(relevance("budget.xlsx", &q, |k| k == 0).is_some());
        assert_eq!(relevance("budget.xlsx", &q, |_| false), None);
    }

    fn sample() -> (Store, Vec<u64>) {
        let mut s = Store::open_in_memory().unwrap();
        let projets = s.create_local_dir(ROOT_DIR_ID, "Projets").unwrap();
        let lanc = s.create_local_dir(&projets.id, "Lancement 2027").unwrap();
        let budget = s.create_local_file(&lanc.id, "Budget 2027.xlsx").unwrap();
        let revue = s
            .create_local_file(&projets.id, "Revue budgétaire T3.pptx")
            .unwrap();
        let ete = s
            .create_local_file(ROOT_DIR_ID, "E\u{301}te\u{301} 2026.pdf")
            .unwrap();
        (
            s,
            vec![projets.ino, lanc.ino, budget.ino, revue.ino, ete.ino],
        )
    }

    #[test]
    fn searches_the_visible_tree() {
        let (mut s, inos) = sample();
        let all = SearchScope::default();
        let r = s.search_names("bud", &all, 10).unwrap();
        assert_eq!(
            r.hits.iter().map(|h| h.ino).collect::<Vec<_>>(),
            vec![inos[2], inos[3]]
        );
        assert_eq!(r.total, 2);
        // Accents and NFD.
        assert_eq!(
            s.search_names("ÉTÉ", &all, 10).unwrap().hits[0].ino,
            inos[4]
        );
        assert_eq!(
            s.search_names("budgetaire", &all, 10).unwrap().hits[0].ino,
            inos[3]
        );
        // Words in a parent folder's name narrow the results.
        let r = s.search_names("lancement budget", &all, 10).unwrap();
        assert_eq!(r.hits[0].ino, inos[2]);
        // Trashed folder: its content disappears too.
        s.local_trash(inos[1], 0.0, false).unwrap();
        assert!(
            s.search_names("budget 2027", &all, 10)
                .unwrap()
                .hits
                .is_empty()
        );
        // Files only / folders only.
        let dirs = SearchScope {
            dirs: Some(true),
            ..Default::default()
        };
        assert_eq!(s.search_names("p", &dirs, 10).unwrap().hits[0].ino, inos[0]);
    }

    #[test]
    fn lists_a_folder() {
        let (s, inos) = sample();
        let scope = SearchScope {
            dir_ino: Some(inos[0]),
            ..Default::default()
        };
        let r = s.search_names("", &scope, 10).unwrap();
        // Folders first, then by name.
        assert_eq!(
            r.hits.iter().map(|h| h.ino).collect::<Vec<_>>(),
            vec![inos[1], inos[3]]
        );
        let r = s.search_names("rev", &scope, 10).unwrap();
        assert_eq!(
            r.hits.iter().map(|h| h.ino).collect::<Vec<_>>(),
            vec![inos[3]]
        );
    }

    /// File database: the shared index is refreshed incrementally (renames, moves, new rows)
    /// and rebuilt after a deletion.
    #[test]
    fn shared_index_follows_changes() {
        let dir = std::env::temp_dir().join(format!(
            "twake-search-{}-{}",
            std::process::id(),
            crate::util::now_s()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("t.db");
        let mut s = Store::open(&db).unwrap();
        let a = s.create_local_dir(ROOT_DIR_ID, "Alpha").unwrap();
        let f = s.create_local_file(&a.id, "note.md").unwrap();
        let all = SearchScope::default();
        let r = s.search_names("note", &all, 10).unwrap();
        assert!(r.rebuilt);
        assert_eq!(r.hits.len(), 1);
        // Another connection (another RPC client) sees the same index, refreshed.
        let mut s2 = Store::open(&db).unwrap();
        s2.local_move(f.ino, &a.id, "compte rendu.md").unwrap();
        let r = s.search_names("compte", &all, 10).unwrap();
        assert!(!r.rebuilt);
        assert_eq!(r.hits[0].ino, f.ino);
        assert!(s.search_names("note", &all, 10).unwrap().hits.is_empty());
        let g = s2
            .create_local_file(ROOT_DIR_ID, "Compte bancaire.pdf")
            .unwrap();
        let r = s.search_names("compte", &all, 10).unwrap();
        assert!(!r.rebuilt);
        assert_eq!(r.total, 2);
        assert!(r.hits.iter().any(|h| h.ino == g.ino));
        s2.conn
            .execute("DELETE FROM nodes WHERE ino = ?1", params![g.ino as i64])
            .unwrap();
        let r = s.search_names("compte", &all, 10).unwrap();
        assert!(r.rebuilt);
        assert_eq!(r.total, 1);
        drop((s, s2));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A real database (a copy: it is migrated), e.g. the `large` data set synced by
    /// `tests/core/bench_large.py`: `TWAKE_SEARCH_DB=/tmp/copy/twake.db cargo test --release -p
    /// twake-core search::tests::bench_db -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_db() {
        let Ok(db) = std::env::var("TWAKE_SEARCH_DB") else {
            return;
        };
        let s = Store::open(std::path::Path::new(&db)).unwrap();
        let all = SearchScope::default();
        let t = std::time::Instant::now();
        let r = s.search_names("", &all, 0).unwrap();
        eprintln!(
            "build: {:?}, {} indexed, {} visible",
            t.elapsed(),
            r.indexed,
            r.total
        );
        let queries = std::env::var("TWAKE_SEARCH_QUERIES")
            .unwrap_or_else(|_| "a,fa,fac,fact,factu,facture,rapport 2024,ete,zzzz,日本".into());
        for q in queries.split(',') {
            let t = std::time::Instant::now();
            let n = 20;
            let mut r = SearchResult::default();
            for _ in 0..n {
                r = s.search_names(q, &all, 50).unwrap();
            }
            let best = r
                .hits
                .first()
                .and_then(|h| s.node_by_ino(h.ino).ok().flatten());
            eprintln!(
                "{q:>14}: {:>8.2?} per query, {:>6} matches, best: {:?}",
                t.elapsed() / n,
                r.total,
                best.map(|b| b.name)
            );
        }
    }

    /// 100 000 items (the size of the `large` data set): build once, then each keystroke.
    /// `cargo test --release -p twake-core search::tests::bench -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_100k() {
        let dir = std::env::temp_dir().join(format!("twake-search-bench-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("b.db");
        let _ = std::fs::remove_file(&db);
        let mut s = Store::open(&db).unwrap();
        let words = [
            "Budget",
            "Plan",
            "Été",
            "Rapport",
            "Facture",
            "Réunion",
            "Projet",
            "Devis",
            "Contrat",
            "Présentation",
            "Notes",
            "Photo",
            "Compte rendu",
            "Lancement",
            "Archive",
        ];
        let ext = ["pdf", "docx", "xlsx", "pptx", "md", "jpg"];
        let t0 = std::time::Instant::now();
        {
            let tx = s.conn.transaction().unwrap();
            let mut ins = tx
                .prepare("INSERT INTO nodes (id, parent_id, name, kind, rev, local_seq) VALUES (?1, ?2, ?3, ?4, '1', ?5)")
                .unwrap();
            let mut dirs = vec![ROOT_DIR_ID.to_owned()];
            for d in 0..5000 {
                let parent = dirs[(d * 7919) % dirs.len()].clone();
                let id = format!("d{d}");
                ins.execute(params![
                    id,
                    parent,
                    format!("{} {d}", words[d % words.len()]),
                    "directory",
                    d as i64
                ])
                .unwrap();
                dirs.push(id);
            }
            for f in 0..95000usize {
                let parent = &dirs[1 + (f * 104729) % 5000];
                let name = format!(
                    "{} {} {f}.{}",
                    words[f % words.len()],
                    words[(f / 15) % words.len()],
                    ext[f % ext.len()]
                );
                ins.execute(params![
                    format!("f{f}"),
                    parent,
                    name,
                    "file",
                    5000 + f as i64
                ])
                .unwrap();
            }
            drop(ins);
            tx.execute(
                "UPDATE meta SET value = '100000' WHERE key = 'local_seq'",
                [],
            )
            .unwrap();
            tx.commit().unwrap();
        }
        eprintln!("insert 100 000 rows: {:?}", t0.elapsed());
        let all = SearchScope::default();
        let t = std::time::Instant::now();
        let r = s.search_names("bud", &all, 50).unwrap();
        eprintln!(
            "first query (build): {:?}, {} matches, {} indexed",
            t.elapsed(),
            r.total,
            r.indexed
        );
        let t = std::time::Instant::now();
        for _ in 0..20 {
            let _: i64 = s
                .conn
                .query_row("SELECT count(*) FROM nodes", [], |r| r.get(0))
                .unwrap();
        }
        eprintln!("count(*): {:?}", t.elapsed() / 20);
        for q in [
            "b",
            "bu",
            "bud",
            "budg",
            "budget",
            "budget 2027",
            "rapport ete",
            "zzz",
            "presentation 9",
        ] {
            let t = std::time::Instant::now();
            let n = 20;
            let mut total = 0;
            for _ in 0..n {
                total = s.search_names(q, &all, 50).unwrap().total;
            }
            eprintln!(
                "{q:>16}: {:>8.2?} per query, {total} matches",
                t.elapsed() / n
            );
        }
        let f = s.node_by_id("f42").unwrap().unwrap();
        s.local_move(f.ino, f.parent_id.as_deref().unwrap(), "Renommé.md")
            .unwrap();
        let t = std::time::Instant::now();
        let r = s.search_names("renomme", &all, 50).unwrap();
        eprintln!(
            "after a rename (incremental): {:?}, rebuilt {}",
            t.elapsed(),
            r.rebuilt
        );
        assert_eq!(r.total, 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
