//! The tantivy index (ADR 028).
//!
//! One document per file: `id` (server id) and its text in the field of its language (`fr` or
//! `en`, detected from stop words), so that each document is stemmed in its own language and the
//! query is looked up in both fields. Analysis: words, lowercase, accents folded **then**
//! stemmed (folding after stemming would miss "electricite" typed without accents). The text is
//! stored (zstd) for the highlighted snippets, also once the content has left the cache (P14).
//!
//! The format of the segments depends on the tantivy version: [`FORMAT`] is written next to the
//! index, a different value wipes it (the indexer then rebuilds it from the contents on the
//! device).

use crate::Result;
use std::path::Path;
use tantivy::collector::TopDocs;
use tantivy::query::{BooleanQuery, Occur, PhraseQuery, Query, TermQuery};
use tantivy::schema::{
    FAST, Field, IndexRecordOption, STORED, STRING, Schema, TextFieldIndexing, TextOptions, Value,
};
use tantivy::snippet::SnippetGenerator;
use tantivy::tokenizer::{
    AsciiFoldingFilter, Language, LowerCaser, RemoveLongFilter, SimpleTokenizer, Stemmer,
    TextAnalyzer,
};
use tantivy::{Index, IndexReader, IndexWriter, ReloadPolicy, TantivyDocument, Term, doc};

/// Version of the index format: bump it when the schema or the analysis changes.
/// Also bumped when the extraction gives a better text (3: xlsx cells, headers and footers, PDF
/// hyphens, HTML attributes; 4: PDF read by MuPDF, stored text at zstd 9): the indexer then
/// extracts again what is on the device.
pub const FORMAT: &str = "4 tantivy-0.27 fr,en fold-then-stem id-fast zstd9";

/// Longest word indexed (bytes): longer ones are noise (base64, hashes).
const MAX_WORD: usize = 40;
/// Most terms a prefix expands to (the first ones in lexicographic order).
const MAX_PREFIX_TERMS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Fr,
    En,
}

/// French or English, by counting stop words in the first 2 000 words; French on a tie (and for
/// a text with no stop word at all, e.g. a spreadsheet): most users write French.
pub fn detect_lang(text: &str) -> Lang {
    const FR: &[&str] = &[
        "le", "la", "les", "des", "est", "et", "une", "du", "que", "pour", "dans", "pas", "au",
        "sur", "qui", "nous", "vous", "il", "elle", "ce",
    ];
    const EN: &[&str] = &[
        "the", "and", "is", "of", "to", "for", "with", "that", "it", "on", "are", "be", "this",
        "you", "we", "was", "have", "from", "by", "an",
    ];
    let (mut fr, mut en) = (0u32, 0u32);
    for w in text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .take(2000)
    {
        let w = w.to_lowercase();
        fr += FR.contains(&w.as_str()) as u32;
        en += EN.contains(&w.as_str()) as u32;
    }
    if en > fr { Lang::En } else { Lang::Fr }
}

fn analyzer(lang: Language) -> TextAnalyzer {
    TextAnalyzer::builder(SimpleTokenizer::default())
        .filter(RemoveLongFilter::limit(MAX_WORD))
        .filter(LowerCaser)
        .filter(AsciiFoldingFilter)
        .filter(Stemmer::new(lang))
        .build()
}

/// Lowercase, accents folded: the form a prefix is compared with (the indexed terms are folded
/// stems, and a stem is a prefix of the folded word in most cases).
fn fold(s: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    s.to_lowercase()
        .nfd()
        .filter(|c| !unicode_normalization::char::is_combining_mark(*c))
        .collect()
}

/// A content match.
#[derive(Debug, Clone, PartialEq)]
pub struct ContentHit {
    pub id: String,
    pub score: f32,
    /// Fragment of the text around the best match, cut into segments, `true` = highlighted.
    pub snippet: Vec<(String, bool)>,
}

pub struct ContentIndex {
    index: Index,
    reader: IndexReader,
    id: Field,
    fr: Field,
    en: Field,
}

impl ContentIndex {
    /// Opens the index in `dir` (created if missing; wiped and recreated when its [`FORMAT`]
    /// differs). Returns the index and `true` when it was (re)created empty.
    pub fn open(dir: &Path) -> Result<(Self, bool)> {
        let format_file = dir.join("FORMAT");
        let same = std::fs::read_to_string(&format_file).is_ok_and(|f| f.trim() == FORMAT);
        let created = !same;
        if !same {
            if dir.exists() {
                std::fs::remove_dir_all(dir)?;
            }
            std::fs::create_dir_all(dir)?;
        }
        let mut sb = Schema::builder();
        let id = sb.add_text_field("id", STRING | STORED | FAST);
        let opts = |tok: &str| {
            TextOptions::default()
                .set_indexing_options(
                    TextFieldIndexing::default()
                        .set_tokenizer(tok)
                        .set_index_option(IndexRecordOption::WithFreqsAndPositions),
                )
                .set_stored()
        };
        let fr = sb.add_text_field("fr", opts("twake_fr"));
        let en = sb.add_text_field("en", opts("twake_en"));
        let schema = sb.build();
        let index = if same {
            Index::open_in_dir(dir)?
        } else {
            let settings = tantivy::IndexSettings {
                docstore_compression: tantivy::store::Compressor::Zstd(
                    tantivy::store::ZstdCompressor {
                        // 9: the stored text 9 % smaller than at 3, same indexing and
                        // snippet times on real documents; 19 saves twice that but indexes 5
                        // times slower (Q11).
                        compression_level: Some(9),
                    },
                ),
                docstore_blocksize: 64 * 1024,
                ..Default::default()
            };
            let i = Index::builder()
                .schema(schema)
                .settings(settings)
                .create_in_dir(dir)?;
            std::fs::write(&format_file, FORMAT)?;
            i
        };
        index
            .tokenizers()
            .register("twake_fr", analyzer(Language::French));
        index
            .tokenizers()
            .register("twake_en", analyzer(Language::English));
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()?;
        Ok((
            Self {
                index,
                reader,
                id,
                fr,
                en,
            },
            created,
        ))
    }

    /// Writer for a batch of changes (one at a time per index; 32 MB of buffer, one thread:
    /// the indexing runs in the background at low priority).
    pub fn writer(&self) -> Result<IndexWriter> {
        Ok(self.index.writer_with_num_threads(1, 32_000_000)?)
    }

    /// Replaces the document of `id` with `text` (in the batch of `w`).
    pub fn put(&self, w: &IndexWriter, id: &str, text: &str) -> Result<()> {
        w.delete_term(Term::from_field_text(self.id, id));
        let f = match detect_lang(text) {
            Lang::Fr => self.fr,
            Lang::En => self.en,
        };
        w.add_document(doc!(self.id => id, f => text))?;
        Ok(())
    }

    pub fn delete(&self, w: &IndexWriter, id: &str) {
        w.delete_term(Term::from_field_text(self.id, id));
    }

    /// Makes the last commit visible to the searches.
    pub fn reload(&self) -> Result<()> {
        Ok(self.reader.reload()?)
    }

    pub fn num_docs(&self) -> u64 {
        self.reader.searcher().num_docs()
    }

    /// Tokens of `text` as analyzed for the field of `lang`.
    fn tokens(&self, lang: Lang, text: &str) -> Vec<String> {
        let name = match lang {
            Lang::Fr => "twake_fr",
            Lang::En => "twake_en",
        };
        let Some(mut a) = self.index.tokenizers().get(name) else {
            return Vec::new();
        };
        let mut ts = a.token_stream(text);
        let mut out = Vec::new();
        while ts.advance() {
            out.push(ts.token().text.clone());
        }
        out
    }

    /// Indexed terms of `field` starting with `prefix` (at most [`MAX_PREFIX_TERMS`]).
    fn expand_prefix(&self, field: Field, prefix: &str) -> Result<Vec<Term>> {
        let searcher = self.reader.searcher();
        let mut terms = std::collections::BTreeSet::new();
        for seg in searcher.segment_readers() {
            let inv = seg.inverted_index(field)?;
            let mut stream = inv.terms().range().ge(prefix.as_bytes()).into_stream()?;
            while stream.advance() {
                let k = stream.key();
                if !k.starts_with(prefix.as_bytes()) {
                    break;
                }
                terms.insert(k.to_vec());
                if terms.len() >= MAX_PREFIX_TERMS {
                    break;
                }
            }
        }
        Ok(terms
            .into_iter()
            .take(MAX_PREFIX_TERMS)
            .filter_map(|k| String::from_utf8(k).ok())
            .map(|t| Term::from_field_text(field, &t))
            .collect())
    }

    /// Query for the user's text: every word must match (in either language field); a quoted
    /// part is an exact phrase; the last word, when the text does not end with a space, also
    /// matches as a prefix (search as you type). `None`: nothing to look for.
    pub fn parse(&self, q: &str) -> Result<Option<Box<dyn Query>>> {
        let parsed = crate::search::parse_query(q);
        let mut must: Vec<(Occur, Box<dyn Query>)> = Vec::new();
        for part in &parsed.parts {
            let mut either: Vec<(Occur, Box<dyn Query>)> = Vec::new();
            for (lang, field) in [(Lang::Fr, self.fr), (Lang::En, self.en)] {
                let toks = self.tokens(lang, &part.text);
                if toks.is_empty() {
                    continue;
                }
                let terms: Vec<Term> = toks
                    .iter()
                    .map(|t| Term::from_field_text(field, t))
                    .collect();
                let q: Box<dyn Query> = if part.phrase && terms.len() > 1 {
                    Box::new(PhraseQuery::new(terms))
                } else {
                    Box::new(BooleanQuery::new(
                        terms
                            .into_iter()
                            .map(|t| {
                                (
                                    Occur::Must,
                                    Box::new(TermQuery::new(t, IndexRecordOption::WithFreqs))
                                        as Box<dyn Query>,
                                )
                            })
                            .collect(),
                    ))
                };
                either.push((Occur::Should, q));
                if part.prefix {
                    let p = fold(&part.text);
                    if p.chars().count() >= 2 {
                        for t in self.expand_prefix(field, &p)? {
                            either.push((
                                Occur::Should,
                                Box::new(TermQuery::new(t, IndexRecordOption::WithFreqs)),
                            ));
                        }
                    }
                }
            }
            if !either.is_empty() {
                must.push((Occur::Must, Box::new(BooleanQuery::new(either))));
            }
        }
        if must.is_empty() {
            return Ok(None);
        }
        Ok(Some(Box::new(BooleanQuery::new(must))))
    }

    /// Best `limit` documents for `q`: (server id, score), best first, without snippets (the
    /// ids are read from a fast field: no stored text decompressed).
    pub fn hits(&self, q: &str, limit: usize) -> Result<Vec<(String, f32)>> {
        let Some(query) = self.parse(q)? else {
            return Ok(Vec::new());
        };
        let searcher = self.reader.searcher();
        let top = searcher.search(&*query, &TopDocs::with_limit(limit.max(1)).order_by_score())?;
        let mut cols = std::collections::HashMap::new();
        let mut out = Vec::with_capacity(top.len());
        let mut buf = String::new();
        for (score, addr) in top {
            let col = match cols.entry(addr.segment_ord) {
                std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                std::collections::hash_map::Entry::Vacant(e) => e.insert(
                    searcher
                        .segment_reader(addr.segment_ord)
                        .fast_fields()
                        .str("id")?,
                ),
            };
            let Some(col) = col else { continue };
            let Some(ord) = col.term_ords(addr.doc_id).next() else {
                continue;
            };
            buf.clear();
            if col.ord_to_str(ord, &mut buf)? {
                out.push((buf.clone(), score));
            }
        }
        Ok(out)
    }

    /// Snippets of `q` in the documents of `ids` (`snippet_chars` long at most).
    pub fn snippets(
        &self,
        q: &str,
        ids: &[String],
        snippet_chars: usize,
    ) -> Result<std::collections::HashMap<String, Vec<(String, bool)>>> {
        let mut out = std::collections::HashMap::new();
        let Some(query) = self.parse(q)? else {
            return Ok(out);
        };
        if ids.is_empty() {
            return Ok(out);
        }
        let searcher = self.reader.searcher();
        let mut gen_fr = SnippetGenerator::create(&searcher, &*query, self.fr)?;
        let mut gen_en = SnippetGenerator::create(&searcher, &*query, self.en)?;
        gen_fr.set_max_num_chars(snippet_chars);
        gen_en.set_max_num_chars(snippet_chars);
        for id in ids {
            let by_id =
                TermQuery::new(Term::from_field_text(self.id, id), IndexRecordOption::Basic);
            let Some((_, addr)) = searcher
                .search(&by_id, &TopDocs::with_limit(1).order_by_score())?
                .into_iter()
                .next()
            else {
                continue;
            };
            let d: TantivyDocument = searcher.doc(addr)?;
            let (generator, text) = match d.get_first(self.fr).and_then(|v| v.as_str()) {
                Some(t) => (&gen_fr, t),
                None => (
                    &gen_en,
                    d.get_first(self.en).and_then(|v| v.as_str()).unwrap_or(""),
                ),
            };
            let s = windowed_snippet(generator, text, snippet_chars);
            out.insert(id.clone(), segments(s.fragment(), s.highlighted()));
        }
        Ok(out)
    }

    /// Best `limit` documents for `q`, with their snippet (`snippet_chars` long at most).
    pub fn search(&self, q: &str, limit: usize, snippet_chars: usize) -> Result<Vec<ContentHit>> {
        let hits = self.hits(q, limit)?;
        let ids: Vec<String> = hits.iter().map(|h| h.0.clone()).collect();
        let mut snippets = self.snippets(q, &ids, snippet_chars)?;
        Ok(hits
            .into_iter()
            .map(|(id, score)| ContentHit {
                snippet: snippets.remove(&id).unwrap_or_default(),
                id,
                score,
            })
            .collect())
    }

    /// Server ids of every indexed document.
    pub fn ids(&self) -> Result<Vec<String>> {
        let searcher = self.reader.searcher();
        let mut out = Vec::new();
        for seg in searcher.segment_readers() {
            let store = seg.get_store_reader(64)?;
            for doc_id in seg.doc_ids_alive() {
                let d: TantivyDocument = store.get(doc_id)?;
                if let Some(id) = d.get_first(self.id).and_then(|v| v.as_str()) {
                    out.push(id.to_owned());
                }
            }
        }
        Ok(out)
    }

    /// Size on disk of the index files (bytes).
    pub fn size_on_disk(dir: &Path) -> u64 {
        fn walk(p: &Path) -> u64 {
            std::fs::read_dir(p)
                .map(|rd| {
                    rd.flatten()
                        .map(|e| match e.metadata() {
                            Ok(m) if m.is_dir() => walk(&e.path()),
                            Ok(m) => m.len(),
                            Err(_) => 0,
                        })
                        .sum()
                })
                .unwrap_or(0)
        }
        walk(dir)
    }
}

/// Cuts `fragment` into (text, highlighted) segments; ranges are byte ranges, sorted.
/// Text looked at per step by [`windowed_snippet`] (bytes).
const SNIPPET_WINDOW: usize = 64 * 1024;

/// Snippet of `text` looked for window by window: tokenizing a whole long text (up to 2 MB)
/// for each result took seconds for a page of results on real documents, and the first match
/// is usually near the start. Windows overlap by more than a snippet, so a match across a
/// boundary is still seen whole. No match in any window (the query matched through another
/// form of a word): the snippet of the first window.
fn windowed_snippet(
    generator: &SnippetGenerator,
    text: &str,
    snippet_chars: usize,
) -> tantivy::snippet::Snippet {
    if text.len() <= SNIPPET_WINDOW {
        return generator.snippet(text);
    }
    let overlap = snippet_chars * 4 + 256;
    let mut first = None;
    let mut start = 0;
    loop {
        let end = floor_boundary(text, start + SNIPPET_WINDOW);
        let s = generator.snippet(&text[start..end]);
        if !s.highlighted().is_empty() {
            return s;
        }
        if first.is_none() {
            first = Some(s);
        }
        if end >= text.len() {
            return first.expect("set on the first window");
        }
        start = floor_boundary(text, end.saturating_sub(overlap)).max(start + 1);
        start = ceil_boundary(text, start);
    }
}

fn floor_boundary(s: &str, mut i: usize) -> usize {
    if i >= s.len() {
        return s.len();
    }
    while !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_boundary(s: &str, mut i: usize) -> usize {
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

fn segments(fragment: &str, ranges: &[std::ops::Range<usize>]) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    let mut at = 0;
    for r in ranges {
        if r.start < at || r.end > fragment.len() || !fragment.is_char_boundary(r.start) {
            continue;
        }
        if r.start > at {
            out.push((fragment[at..r.start].to_owned(), false));
        }
        out.push((fragment[r.start..r.end].to_owned(), true));
        at = r.end;
    }
    if at < fragment.len() {
        out.push((fragment[at..].to_owned(), false));
    }
    // Whitespace runs (line breaks of the source) shown as one space.
    out.into_iter()
        .map(|(t, h)| (squash(&t), h))
        .filter(|(t, _)| !t.is_empty())
        .collect()
}

fn squash(t: &str) -> String {
    let mut out = String::with_capacity(t.len());
    let mut space = false;
    for c in t.chars() {
        if c.is_whitespace() {
            space = true;
        } else {
            if space {
                out.push(' ');
                space = false;
            }
            out.push(c);
        }
    }
    if space {
        out.push(' ');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("twake-index-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    fn build(dir: &Path, docs: &[(&str, &str)]) -> ContentIndex {
        let (ix, created) = ContentIndex::open(dir).unwrap();
        assert!(created);
        let mut w = ix.writer().unwrap();
        for (id, text) in docs {
            ix.put(&w, id, text).unwrap();
        }
        w.commit().unwrap();
        ix.reload().unwrap();
        ix
    }

    fn ids(ix: &ContentIndex, q: &str) -> Vec<String> {
        let mut v: Vec<String> = ix
            .search(q, 20, 120)
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        v.sort();
        v
    }

    #[test]
    fn finds_words_across_inflections_accents_and_languages() {
        let d = tmp("quality");
        let ix = build(
            &d,
            &[
                (
                    "a",
                    "Le chiffrement des fichiers du coffre est fait sur le poste.",
                ),
                ("b", "Les fichiers chiffrés ne quittent jamais l'appareil."),
                (
                    "c",
                    "L'été dernier, à Besançon, la facture d'électricité est arrivée.",
                ),
                (
                    "d",
                    "The encrypted files never leave the device; encryption is local.",
                ),
                (
                    "e",
                    "Réunion du comité de pilotage : la synchronisation hors ligne.",
                ),
                ("f", "Les synchronisations échouées sont réessayées."),
            ],
        );
        assert_eq!(ids(&ix, "chiffré "), ["a", "b"]);
        assert_eq!(ids(&ix, "fichier "), ["a", "b"]);
        assert_eq!(ids(&ix, "file "), ["d"]);
        assert_eq!(ids(&ix, "ELECTRICITE "), ["c"]);
        assert_eq!(ids(&ix, "besancon ete "), ["c"]);
        assert_eq!(ids(&ix, "\"comité de pilotage\""), ["e"]);
        assert!(ids(&ix, "\"pilotage comité\"").is_empty());
        assert_eq!(ids(&ix, "synchro"), ["e", "f"]); // prefix of the last word
        assert!(ids(&ix, "synchro ").is_empty()); // a whole word: no prefix
        assert_eq!(ids(&ix, "encryption "), ["d"]);
        assert!(ids(&ix, "  ").is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn snippet_highlights_the_matches() {
        let d = tmp("snippet");
        let ix = build(
            &d,
            &[(
                "a",
                "Bonjour.\n\nLa facture d'électricité de mars est arrivée hier.",
            )],
        );
        let h = ix.search("electricite", 5, 80).unwrap();
        assert_eq!(h.len(), 1);
        let hl: Vec<&str> = h[0]
            .snippet
            .iter()
            .filter(|s| s.1)
            .map(|s| s.0.as_str())
            .collect();
        assert_eq!(hl, ["électricité"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn snippet_of_a_long_text_finds_a_match_far_from_the_start() {
        let d = tmp("snippet-long");
        // ~300 KB of accented filler (multibyte at every window boundary), the word at the end.
        let long = format!(
            "{}La facture d'électricité de mars est arrivée.",
            "Été à Besançon, rien à signaler. ".repeat(9000)
        );
        let ix = build(&d, &[("a", long.as_str())]);
        let h = ix.search("electricite", 5, 80).unwrap();
        let hl: Vec<&str> = h[0]
            .snippet
            .iter()
            .filter(|s| s.1)
            .map(|s| s.0.as_str())
            .collect();
        assert_eq!(hl, ["électricité"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn put_replaces_delete_removes_and_format_change_wipes() {
        let d = tmp("update");
        let ix = build(&d, &[("a", "premier texte"), ("b", "autre chose")]);
        let mut w = ix.writer().unwrap();
        ix.put(&w, "a", "second contenu").unwrap();
        ix.delete(&w, "b");
        w.commit().unwrap();
        ix.reload().unwrap();
        assert!(ids(&ix, "premier ").is_empty());
        assert_eq!(ids(&ix, "second "), ["a"]);
        assert_eq!(ix.ids().unwrap(), ["a"]);
        drop((w, ix));
        // Reopened as is.
        let (ix, created) = ContentIndex::open(&d).unwrap();
        assert!(!created);
        assert_eq!(ix.num_docs(), 1);
        drop(ix);
        // Another format: wiped.
        std::fs::write(d.join("FORMAT"), "0 old").unwrap();
        let (ix, created) = ContentIndex::open(&d).unwrap();
        assert!(created);
        assert_eq!(ix.num_docs(), 0);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn language_detection() {
        assert_eq!(detect_lang("Le fichier est dans le dossier"), Lang::Fr);
        assert_eq!(detect_lang("The file is in the folder"), Lang::En);
        assert_eq!(detect_lang("1;2;3"), Lang::Fr);
    }
}
