//! `search.query`: the name search of the store (every item, downloaded or not) merged with the
//! content index (files whose text was indexed), filtered and ranked.
//!
//! Ranking: a name match keeps the score of the name search (0 to 1000: exact name, prefix,
//! word start, ...); a content-only match gets 100 to 500 according to its BM25 score relative
//! to the best content match of the query; a file matching both gets its name score plus 50.
//! Names first because a name match is what the user most often looks for; the UI shows the
//! content matches with their snippet.

use crate::Result;
use crate::engine::ContentIndex;
use std::collections::HashMap;
use twake_core::search::SearchScope;
use twake_core::store::Store;

/// A part of the user's text: a word, or a quoted phrase.
#[derive(Debug, Clone, PartialEq)]
pub struct Part {
    pub text: String,
    pub phrase: bool,
    /// Last word of a text that does not end with a space or a quote: also a prefix.
    pub prefix: bool,
}

#[derive(Debug, Default, PartialEq)]
pub struct Parsed {
    pub parts: Vec<Part>,
}

/// Splits the user's text into words and "quoted phrases" (an unclosed quote runs to the end).
pub fn parse_query(q: &str) -> Parsed {
    let mut parts = Vec::new();
    for (i, chunk) in q.split('"').enumerate() {
        if i % 2 == 1 {
            if !chunk.trim().is_empty() {
                parts.push(Part {
                    text: chunk.trim().to_owned(),
                    phrase: true,
                    prefix: false,
                });
            }
        } else {
            for w in chunk.split_whitespace() {
                parts.push(Part {
                    text: w.to_owned(),
                    phrase: false,
                    prefix: false,
                });
            }
        }
    }
    let typing = !q.ends_with(char::is_whitespace) && !q.ends_with('"');
    if typing && let Some(last) = parts.last_mut().filter(|p| !p.phrase) {
        last.prefix = true;
    }
    Parsed { parts }
}

/// Kind of file, from its mime type and name (filter "type" of `search.query`).
pub fn file_class(mime: Option<&str>, name: &str) -> &'static str {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    let m = mime.unwrap_or("");
    match ext.as_deref() {
        Some("pdf") => return "pdf",
        Some("doc" | "docx" | "odt" | "rtf" | "md" | "txt") => return "text",
        Some("xls" | "xlsx" | "ods" | "csv") => return "spreadsheet",
        Some("ppt" | "pptx" | "odp") => return "slides",
        Some("eml" | "msg") => return "mail",
        _ => {}
    }
    match m.split('/').next().unwrap_or("") {
        "image" => "image",
        "video" => "video",
        "audio" => "audio",
        "text" => "text",
        _ => "other",
    }
}

/// Restrictions of `search.query`.
#[derive(Debug, Clone, Default)]
pub struct Filters {
    /// Only files (`Some(false)`) or folders (`Some(true)`).
    pub dirs: Option<bool>,
    /// Only under this folder (any depth).
    pub under: Option<u64>,
    /// Only these classes of files ([`file_class`]).
    pub classes: Vec<String>,
    /// Modified at or after / before (Unix seconds).
    pub after: Option<i64>,
    pub before: Option<i64>,
    /// Only in this drive (feed: `personal` or `drive:<sharing id>`).
    pub feed: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Item {
    pub ino: u64,
    pub score: u32,
    pub name_match: bool,
    /// Server id of a content match.
    pub content_id: Option<String>,
    /// Snippet of a content match.
    pub snippet: Option<Vec<(String, bool)>>,
}

#[derive(Debug, Default)]
pub struct Outcome {
    pub items: Vec<Item>,
    /// Visible name matches in total.
    pub name_total: usize,
    /// Content matches kept (after the visibility and the filters), among the best looked at.
    pub content_hits: usize,
}

/// Content matches looked at per query: enough for the filters to leave `limit` of them.
const CONTENT_POOL: usize = 200;

pub fn search(
    store: &Store,
    index: Option<&ContentIndex>,
    q: &str,
    filters: &Filters,
    limit: usize,
    snippet_chars: usize,
    snippet_from: usize,
) -> Result<Outcome> {
    let mut out = Outcome::default();
    if q.trim().is_empty() {
        return Ok(out);
    }
    // Names: the in-memory name index of the store (also folders, also not downloaded).
    let names = store.search_names(
        q,
        &SearchScope {
            dir_ino: None,
            dirs: filters.dirs,
        },
        CONTENT_POOL.max(limit),
    )?;
    out.name_total = names.total;
    let mut by_ino: HashMap<u64, Item> = HashMap::new();
    for h in names.hits {
        by_ino.insert(
            h.ino,
            Item {
                ino: h.ino,
                score: h.score,
                name_match: true,
                content_id: None,
                snippet: None,
            },
        );
    }
    // Content: files only.
    if filters.dirs != Some(true)
        && let Some(ix) = index
    {
        let hits = ix.hits(q, CONTENT_POOL)?;
        let best = hits.first().map(|h| h.1).unwrap_or(1.0).max(f32::EPSILON);
        for (id, score) in hits {
            let Some(ino) = store.ino_of(&id)? else {
                continue; // gone since: the indexer drops it soon
            };
            let content_score = 100 + (400.0 * (score / best).clamp(0.0, 1.0)) as u32;
            match by_ino.get_mut(&ino) {
                Some(it) => {
                    it.score = (it.score + 50).min(1050);
                    it.content_id = Some(id);
                }
                None => {
                    by_ino.insert(
                        ino,
                        Item {
                            ino,
                            score: content_score,
                            name_match: false,
                            content_id: Some(id),
                            snippet: None,
                        },
                    );
                }
            }
        }
    }
    // Visibility (trash, hidden items) and filters.
    let inos: Vec<u64> = by_ino.keys().copied().collect();
    let vis = store.visible_ancestors(&inos)?;
    let need_node = !filters.classes.is_empty()
        || filters.after.is_some()
        || filters.before.is_some()
        || filters.feed.is_some();
    let mut items = Vec::new();
    for (ino, anc) in inos.into_iter().zip(vis) {
        let Some(anc) = anc else { continue };
        if let Some(u) = filters.under
            && !anc.contains(&u)
        {
            continue;
        }
        if need_node {
            let Some(n) = store.node_by_ino(ino)? else {
                continue;
            };
            if !filters.classes.is_empty()
                && (n.is_dir()
                    || !filters
                        .classes
                        .iter()
                        .any(|c| c == file_class(n.mime.as_deref(), &n.name)))
            {
                continue;
            }
            if filters.after.is_some_and(|a| n.mtime < a)
                || filters.before.is_some_and(|b| n.mtime >= b)
                || filters.feed.as_ref().is_some_and(|f| *f != n.feed)
            {
                continue;
            }
        }
        let it = by_ino.remove(&ino).expect("collected above");
        out.content_hits += it.content_id.is_some() as usize;
        items.push(it);
    }
    items.sort_by(|a, b| b.score.cmp(&a.score).then(a.ino.cmp(&b.ino)));
    items.truncate(limit);
    // Snippets for the items shown only (the costly part: stored text decompressed).
    if let Some(ix) = index {
        let ids: Vec<String> = items
            .iter()
            .skip(snippet_from)
            .filter_map(|i| i.content_id.clone())
            .collect();
        let mut snippets = ix.snippets(q, &ids, snippet_chars)?;
        // Before `snippet_from`: an empty snippet (still a content match).
        for it in &mut items {
            if let Some(id) = &it.content_id {
                it.snippet = Some(snippets.remove(id).unwrap_or_default());
            }
        }
    }
    out.items = items;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(text: &str, phrase: bool, prefix: bool) -> Part {
        Part {
            text: text.into(),
            phrase,
            prefix,
        }
    }

    #[test]
    fn parses_words_phrases_and_the_prefix_being_typed() {
        assert_eq!(
            parse_query("facture \"mars 2026\" élec").parts,
            [
                p("facture", false, false),
                p("mars 2026", true, false),
                p("élec", false, true)
            ]
        );
        assert_eq!(parse_query("facture ").parts, [p("facture", false, false)]);
        assert_eq!(
            parse_query("\"comité de").parts,
            [p("comité de", true, false)]
        );
        assert!(parse_query("   ").parts.is_empty());
    }

    #[test]
    fn classes() {
        assert_eq!(file_class(Some("application/pdf"), "a.PDF"), "pdf");
        assert_eq!(file_class(None, "budget.ods"), "spreadsheet");
        assert_eq!(file_class(Some("image/png"), "x.png"), "image");
        assert_eq!(
            file_class(Some("application/octet-stream"), "x.bin"),
            "other"
        );
    }
}
