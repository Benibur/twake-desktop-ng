//! Throw-away benchmark for the stream `index-plein-texte` (docs/specs/index-plein-texte.md § 5, § 7 step 1):
//! tantivy vs SQLite FTS5 on the same corpus: build time, size against the extracted text, query latency
//! (words, phrase, prefix; top 20 with highlighted snippets), French/English stemming quality.
//!
//! Usage: index-engines <out_dir> <n_docs> <corpus_dir>...
//! The corpus is made of the paragraphs of the Markdown/text files under the corpus dirs (French docs of this
//! repo, English docs of cozy-stack); each synthetic document is a run of consecutive paragraphs of a log-uniform
//! size (300 B to 30 KB), so the vocabulary and the term distribution stay those of real documents.

use rusqlite::{Connection, params};
use rust_stemmers::{Algorithm, Stemmer};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Instant;
use tantivy::collector::TopDocs;
use tantivy::query::QueryParser;
use tantivy::schema::{
    Field, IndexRecordOption, STORED, STRING, Schema, TextFieldIndexing, TextOptions, Value,
};
use tantivy::snippet::SnippetGenerator;
use tantivy::tokenizer::{
    AsciiFoldingFilter, Language, LowerCaser, RemoveLongFilter, SimpleTokenizer, Stemmer as TStemmer,
    TextAnalyzer,
};
use tantivy::{Index, IndexWriter, TantivyDocument, doc};
use unicode_normalization::UnicodeNormalization;

// ------------------------------------------------------------------------------------------------ corpus

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            walk(&p, out);
        } else if matches!(p.extension().and_then(|e| e.to_str()), Some("md" | "txt")) {
            out.push(p);
        }
    }
}

fn paragraphs(dirs: &[String]) -> Vec<String> {
    let mut files = Vec::new();
    for d in dirs {
        walk(Path::new(d), &mut files);
    }
    files.sort();
    let mut out = Vec::new();
    for f in files {
        let Ok(s) = std::fs::read_to_string(&f) else { continue };
        for p in s.split("\n\n") {
            let p = p.trim();
            if p.len() > 40 {
                out.push(p.to_owned());
            }
        }
    }
    out
}

fn make_docs(pool: &[String], n: usize) -> Vec<String> {
    let mut rng = Rng(0x9E3779B97F4A7C15);
    (0..n)
        .map(|_| {
            let target = (300.0 * (100f64).powf(rng.unit())) as usize; // 300 B .. 30 KB, log-uniform
            let mut i = rng.below(pool.len());
            let mut s = String::new();
            while s.len() < target {
                s.push_str(&pool[i % pool.len()]);
                s.push_str("\n\n");
                i += 1;
            }
            s
        })
        .collect()
}

// ------------------------------------------------------------------------------------------------ analysis

/// French or English, by stop-word count (the index stems each document with its own language).
fn is_french(text: &str) -> bool {
    const FR: &[&str] = &["le", "la", "les", "des", "est", "et", "une", "du", "que", "pour", "dans", "pas", "au"];
    const EN: &[&str] = &["the", "and", "is", "of", "to", "for", "with", "that", "it", "on", "are", "be"];
    let (mut fr, mut en) = (0, 0);
    for w in text.split(|c: char| !c.is_alphanumeric()).take(2000) {
        let w = w.to_lowercase();
        if FR.contains(&w.as_str()) {
            fr += 1;
        }
        if EN.contains(&w.as_str()) {
            en += 1;
        }
    }
    fr >= en
}

fn fold(s: &str) -> String {
    s.nfd().filter(|c| !unicode_normalization::char::is_combining_mark(*c)).collect()
}

/// Same chain as the tantivy analyzer: words, lowercase, stem, fold accents.
fn analyze(text: &str, st: &Stemmer) -> Vec<(usize, usize, String)> {
    let mut out = Vec::new();
    let mut start = None;
    for (i, c) in text.char_indices().chain(std::iter::once((text.len(), ' '))) {
        if c.is_alphanumeric() {
            start.get_or_insert(i);
        } else if let Some(s) = start.take() {
            let w = &text[s..i];
            if w.len() <= 40 {
                out.push((s, i, st.stem(&fold(&w.to_lowercase())).into_owned()));
            }
        }
    }
    out
}

fn analyzer(lang: Language) -> TextAnalyzer {
    TextAnalyzer::builder(SimpleTokenizer::default())
        .filter(RemoveLongFilter::limit(40))
        .filter(LowerCaser)
        .filter(AsciiFoldingFilter)
        .filter(TStemmer::new(lang))
        .build()
}

fn dir_size(p: &Path) -> u64 {
    let mut n = 0;
    if let Ok(rd) = std::fs::read_dir(p) {
        for e in rd.flatten() {
            let m = e.metadata().unwrap();
            n += if m.is_dir() { dir_size(&e.path()) } else { m.len() };
        }
    }
    n
}

fn pct(v: &mut [f64], p: f64) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() as f64 - 1.0) * p).round() as usize]
}

// ------------------------------------------------------------------------------------------------ tantivy

struct Tv {
    index: Index,
    id: Field,
    fr: Field,
    en: Field,
}

fn tv_open(dir: &Path) -> Tv {
    tv_open_with(dir, true, false)
}

fn tv_open_with(dir: &Path, stored: bool, zstd: bool) -> Tv {
    let mut sb = Schema::builder();
    let id = sb.add_text_field("id", STRING | STORED);
    let opts = |tok: &str| {
        let o = TextOptions::default().set_indexing_options(
            TextFieldIndexing::default()
                .set_tokenizer(tok)
                .set_index_option(IndexRecordOption::WithFreqsAndPositions),
        );
        if stored { o.set_stored() } else { o }
    };
    let fr = sb.add_text_field("fr", opts("fr"));
    let en = sb.add_text_field("en", opts("en"));
    std::fs::create_dir_all(dir).unwrap();
    let mut settings = tantivy::IndexSettings::default();
    if zstd {
        settings.docstore_compression =
            tantivy::store::Compressor::Zstd(tantivy::store::ZstdCompressor { compression_level: Some(3) });
        settings.docstore_blocksize = 64 * 1024;
    }
    let index = Index::builder().schema(sb.build()).settings(settings).create_in_dir(dir).unwrap();
    index.tokenizers().register("fr", analyzer(Language::French));
    index.tokenizers().register("en", analyzer(Language::English));
    Tv { index, id, fr, en }
}

fn tv_build(tv: &Tv, docs: &[String]) {
    let mut w: IndexWriter = tv.index.writer_with_num_threads(2, 100_000_000).unwrap();
    for (i, d) in docs.iter().enumerate() {
        let f = if is_french(d) { tv.fr } else { tv.en };
        w.add_document(doc!(tv.id => i.to_string(), f => d.as_str())).unwrap();
    }
    w.commit().unwrap();
    w.wait_merging_threads().unwrap();
}

/// Returns (hits, ids) for a query in the query parser syntax (words AND-ed, "phrase", prefix*).
fn tv_query(tv: &Tv, q: &str, snippets: bool) -> Vec<(String, String)> {
    let reader = tv.index.reader().unwrap();
    let searcher = reader.searcher();
    let mut qp = QueryParser::for_index(&tv.index, vec![tv.fr, tv.en]);
    qp.set_conjunction_by_default();
    let query: Box<dyn tantivy::query::Query> = match q.rsplit_once(' ').map_or(("", q), |(a, b)| (a, b)) {
        (rest, last) if last.ends_with('*') && !last.starts_with('"') => {
            use tantivy::query::{BooleanQuery, Occur, RegexQuery};
            let p = fold(&last.trim_end_matches('*').to_lowercase());
            let pre: Box<dyn tantivy::query::Query> = Box::new(BooleanQuery::new(vec![
                (Occur::Should, Box::new(RegexQuery::from_pattern(&format!("{p}.*"), tv.fr).unwrap()) as Box<dyn tantivy::query::Query>),
                (Occur::Should, Box::new(RegexQuery::from_pattern(&format!("{p}.*"), tv.en).unwrap())),
            ]));
            if rest.is_empty() { pre } else { Box::new(BooleanQuery::new(vec![(Occur::Must, qp.parse_query(rest).unwrap()), (Occur::Must, pre)])) }
        }
        _ => qp.parse_query(q).unwrap(),
    };
    let top = searcher.search(&query, &TopDocs::with_limit(20).order_by_score()).unwrap();
    let gens = if snippets {
        Some((
            SnippetGenerator::create(&searcher, &*query, tv.fr).unwrap(),
            SnippetGenerator::create(&searcher, &*query, tv.en).unwrap(),
        ))
    } else {
        None
    };
    top.into_iter()
        .map(|(_, addr)| {
            let d: TantivyDocument = searcher.doc(addr).unwrap();
            let id = d.get_first(tv.id).and_then(|v| v.as_str()).unwrap().to_owned();
            let snip = match &gens {
                Some((gfr, gen_en)) => {
                    let s = gfr.snippet_from_doc(&d);
                    if s.fragment().is_empty() { gen_en.snippet_from_doc(&d).to_html() } else { s.to_html() }
                }
                None => String::new(),
            };
            (id, snip)
        })
        .collect()
}

// ------------------------------------------------------------------------------------------------ FTS5

/// Contentless FTS5 table fed with the analyzed tokens (same chain as tantivy: there is no French stemmer in
/// SQLite), plus the zstd-compressed text in a side table for the snippets (FTS5's `snippet()` would show the
/// stems).
fn fts_open(path: &Path) -> Connection {
    let _ = std::fs::remove_file(path);
    let c = Connection::open(path).unwrap();
    c.execute_batch(
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
         CREATE VIRTUAL TABLE fts USING fts5(body, content='', tokenize='unicode61 remove_diacritics 2');
         CREATE TABLE docs (rowid INTEGER PRIMARY KEY, fr INTEGER NOT NULL, text BLOB NOT NULL);",
    )
    .unwrap();
    c
}

fn fts_build(c: &mut Connection, docs: &[String], fr: &Stemmer, en: &Stemmer) {
    let tx = c.transaction().unwrap();
    {
        let mut ins = tx.prepare("INSERT INTO fts (rowid, body) VALUES (?1, ?2)").unwrap();
        let mut ind = tx.prepare("INSERT INTO docs (rowid, fr, text) VALUES (?1, ?2, ?3)").unwrap();
        for (i, d) in docs.iter().enumerate() {
            let isfr = is_french(d);
            let toks = analyze(d, if isfr { fr } else { en });
            let body: Vec<&str> = toks.iter().map(|t| t.2.as_str()).collect();
            ins.execute(params![i as i64, body.join(" ")]).unwrap();
            ind.execute(params![i as i64, isfr, zstd::encode_all(d.as_bytes(), 3).unwrap()]).unwrap();
        }
    }
    tx.commit().unwrap();
    c.execute_batch("INSERT INTO fts(fts) VALUES('optimize'); VACUUM;").unwrap();
}

/// Same query language as the tantivy runs: words (AND), "phrase", last word prefix with `*`.
fn fts_match(q: &str, fr: &Stemmer, en: &Stemmer) -> String {
    let stem = |w: &str, st: &Stemmer| st.stem(&fold(&w.to_lowercase())).into_owned();
    if let Some(p) = q.strip_prefix('"').and_then(|q| q.strip_suffix('"')) {
        let a: Vec<String> = p.split_whitespace().map(|w| stem(w, fr)).collect();
        let b: Vec<String> = p.split_whitespace().map(|w| stem(w, en)).collect();
        return format!("\"{}\" OR \"{}\"", a.join(" "), b.join(" "));
    }
    q.split_whitespace()
        .map(|w| match w.strip_suffix('*') {
            Some(p) => format!("\"{}\"*", fold(&p.to_lowercase())),
            None => format!("(\"{}\" OR \"{}\")", stem(w, fr), stem(w, en)),
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn fts_snippet(text: &str, terms: &HashSet<String>, st: &Stemmer) -> String {
    let toks = analyze(text, st);
    let Some(pos) = toks.iter().position(|t| terms.contains(&t.2)) else { return String::new() };
    let from = pos.saturating_sub(10);
    let to = (pos + 20).min(toks.len());
    let mut s = String::new();
    let mut last = toks[from].0;
    for t in &toks[from..to] {
        s.push_str(&text[last..t.0]);
        if terms.contains(&t.2) {
            s.push_str("<b>");
            s.push_str(&text[t.0..t.1]);
            s.push_str("</b>");
        } else {
            s.push_str(&text[t.0..t.1]);
        }
        last = t.1;
    }
    s
}

fn fts_query(c: &Connection, q: &str, fr: &Stemmer, en: &Stemmer, snippets: bool) -> Vec<(String, String)> {
    let m = fts_match(q, fr, en);
    let mut st = c.prepare_cached("SELECT rowid FROM fts WHERE fts MATCH ?1 ORDER BY bm25(fts) LIMIT 20").unwrap();
    let ids: Vec<i64> = st.query_map(params![m], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
    let terms: HashSet<String> = q
        .trim_matches('"')
        .split_whitespace()
        .flat_map(|w| {
            let w = w.trim_end_matches('*');
            [fr.stem(&fold(&w.to_lowercase())).into_owned(), en.stem(&fold(&w.to_lowercase())).into_owned()]
        })
        .collect();
    ids.into_iter()
        .map(|id| {
            let snip = if snippets {
                let (isfr, blob): (bool, Vec<u8>) = c
                    .query_row("SELECT fr, text FROM docs WHERE rowid = ?1", params![id], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })
                    .unwrap();
                let text = String::from_utf8(zstd::decode_all(&blob[..]).unwrap()).unwrap();
                fts_snippet(&text, &terms, if isfr { fr } else { en })
            } else {
                String::new()
            };
            (id.to_string(), snip)
        })
        .collect()
}

// ------------------------------------------------------------------------------------------------ quality

/// Small fixed set: does a query find the document it should (stemming, accents, case, phrase, prefix)?
fn quality(out: &Path, fr: &Stemmer, en: &Stemmer) {
    let docs: Vec<String> = [
        "Le chiffrement des fichiers du coffre est fait sur le poste.",
        "Les fichiers chiffrés ne quittent jamais l'appareil.",
        "L'été dernier, nous avons déménagé à Besançon ; la facture d'électricité est arrivée.",
        "ÉLECTRICITÉ : relevé du compteur, échéancier annuel.",
        "The encrypted files never leave the device; encryption happens locally.",
        "Réunion du comité de pilotage : décisions sur la synchronisation hors ligne.",
        "Les synchronisations échouées sont réessayées toutes les dix minutes.",
        "Il a mangé une pomme. Elle mangeait des pommes de terre.",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let cases: &[(&str, &[usize])] = &[
        ("chiffré", &[0, 1]),
        ("fichier", &[0, 1]),
        ("file", &[4]),
        ("ete", &[2]),
        ("electricite", &[2, 3]),
        ("Electricité facture", &[2]),
        ("synchronisation", &[5, 6]),
        ("\"comité de pilotage\"", &[5]),
        ("\"pilotage comité\"", &[]),
        ("synchro*", &[5, 6]),
        ("manger pomme", &[7]),
        ("encryption", &[4]),
        ("besancon", &[2]),
    ];
    let tv = tv_open(&out.join("q-tantivy"));
    tv_build(&tv, &docs);
    let mut c = fts_open(&out.join("q-fts5.db"));
    fts_build(&mut c, &docs, fr, en);
    println!("\n## Quality (expected documents found / unexpected documents)");
    for (q, exp) in cases {
        let mut line = format!("- `{q}` expected {exp:?}:");
        for (name, got) in [
            ("tantivy", tv_query(&tv, q, false)),
            ("fts5", fts_query(&c, q, fr, en, false)),
        ] {
            let got: HashSet<usize> = got.iter().map(|g| g.0.parse().unwrap()).collect();
            let missing = exp.iter().filter(|e| !got.contains(e)).count();
            let extra = got.iter().filter(|g| !exp.contains(g)).count();
            line.push_str(&format!(
                " {name} {}",
                if missing + extra == 0 { "ok".into() } else { format!("missing {missing} extra {extra} {got:?}") }
            ));
        }
        println!("{line}");
    }
}

// ------------------------------------------------------------------------------------------------ main

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let out = PathBuf::from(&args[1]);
    let n: usize = args[2].parse().unwrap();
    let _ = std::fs::remove_dir_all(&out);
    std::fs::create_dir_all(&out).unwrap();
    let fr = Stemmer::create(Algorithm::French);
    let en = Stemmer::create(Algorithm::English);

    quality(&out, &fr, &en);

    let pool = paragraphs(&args[3..]);
    let docs = make_docs(&pool, n);
    let text: u64 = docs.iter().map(|d| d.len() as u64).sum();
    let nfr = docs.iter().filter(|d| is_french(d)).count();
    println!(
        "\n## Corpus: {} paragraphs, {n} documents ({nfr} French), {:.1} MB of text",
        pool.len(),
        text as f64 / 1e6
    );

    let t = Instant::now();
    let tv = tv_open(&out.join("tantivy"));
    tv_build(&tv, &docs);
    let tv_build_s = t.elapsed().as_secs_f64();
    let tv_size = dir_size(&out.join("tantivy"));

    for (name, stored, z) in [("tantivy-zstd", true, true), ("tantivy-nostore", false, false)] {
        let t = Instant::now();
        let v = tv_open_with(&out.join(name), stored, z);
        tv_build(&v, &docs);
        let sz = dir_size(&out.join(name));
        println!("- {name}: {:.1} s, {:.1} MB = {:.0} % of the text", t.elapsed().as_secs_f64(), sz as f64 / 1e6, sz as f64 * 100.0 / text as f64);
    }

    let t = Instant::now();
    let mut c = fts_open(&out.join("fts5.db"));
    fts_build(&mut c, &docs, &fr, &en);
    let fts_build_s = t.elapsed().as_secs_f64();
    let fts_size = std::fs::metadata(out.join("fts5.db")).unwrap().len();
    let fts_text: i64 = c.query_row("SELECT sum(length(text)) FROM docs", [], |r| r.get(0)).unwrap();

    println!("\n## Build and size (text {:.1} MB)", text as f64 / 1e6);
    println!(
        "- tantivy: {tv_build_s:.1} s ({:.1} MB/s), {:.1} MB = {:.0} % of the text (stored text compressed included)",
        text as f64 / 1e6 / tv_build_s,
        tv_size as f64 / 1e6,
        tv_size as f64 * 100.0 / text as f64
    );
    println!(
        "- fts5: {fts_build_s:.1} s ({:.1} MB/s), {:.1} MB = {:.0} % of the text (of which zstd text {:.1} MB)",
        text as f64 / 1e6 / fts_build_s,
        fts_size as f64 / 1e6,
        fts_size as f64 * 100.0 / text as f64,
        fts_text as f64 / 1e6
    );

    let queries = [
        "fichier", "synchronisation", "chiffrement clé", "token", "partage dossier", "\"mode hors ligne\"",
        "instance", "conflit", "sharing", "\"the server\"", "synchro*", "permission*", "document",
        "utilisateur droits", "ADR", "électricité", "erreur réseau", "couchdb", "les", "drive partagé",
    ];
    println!("\n## Queries (top 20, with snippets; ms; 3 rounds after a warm-up)");
    let reader_warm = tv_query(&tv, "fichier", true);
    let _ = (reader_warm, fts_query(&c, "fichier", &fr, &en, true));
    let (mut lt, mut lf) = (Vec::new(), Vec::new());
    for q in queries {
        let (mut bt, mut bf) = (f64::MAX, f64::MAX);
        for _ in 0..3 {
            let t = Instant::now();
            let a = tv_query(&tv, q, true);
            bt = bt.min(t.elapsed().as_secs_f64() * 1000.0);
            lt.push(t.elapsed().as_secs_f64() * 1000.0);
            let t = Instant::now();
            let b = fts_query(&c, q, &fr, &en, true);
            bf = bf.min(t.elapsed().as_secs_f64() * 1000.0);
            lf.push(t.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box((a, b));
        }
        println!("- `{q}`: tantivy {bt:.1} ms, fts5 {bf:.1} ms");
    }
    println!(
        "- p50 / p95: tantivy {:.1} / {:.1} ms; fts5 {:.1} / {:.1} ms",
        pct(&mut lt.clone(), 0.5),
        pct(&mut lt, 0.95),
        pct(&mut lf.clone(), 0.5),
        pct(&mut lf, 0.95)
    );
    println!("\n## Snippet sample (`chiffrement clé`)");
    for (name, r) in [("tantivy", tv_query(&tv, "chiffrement clé", true)), ("fts5", fts_query(&c, "chiffrement clé", &fr, &en, true))] {
        println!("- {name}: {}", r.first().map(|r| r.1.replace('\n', " ")).unwrap_or_default());
    }
}
