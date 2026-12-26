//! Office Open XML (docx, xlsx, pptx) and OpenDocument (odt, ods, odp): text nodes of the XML
//! parts of the zip. Zip bombs: at most [`MAX_ENTRIES`] entries, and the uncompressed bytes read
//! are counted against [`Limits::max_unzipped`] (the sizes declared by the archive are not
//! trusted).

use super::{Format, Limits, TextOut};
use quick_xml::events::Event;
use std::io::Read;

const MAX_ENTRIES: usize = 20_000;

/// How to read the text of one kind of XML part.
struct Rules {
    /// Text is kept only inside these elements (local names); empty: all text.
    text_in: &'static [&'static str],
    /// End of these elements: line break.
    breaks: &'static [&'static str],
    /// These (empty) elements, and the end of these elements: a space.
    spaces: &'static [&'static str],
    /// These (empty) elements: a line break.
    newlines: &'static [&'static str],
    /// Start of these elements: a space (a note's body inside a sentence).
    open_space: &'static [&'static str],
    /// These elements and all they contain are left out.
    skip: &'static [&'static str],
}

/// docx, pptx. `mc:Fallback`: the same text box again, for older readers.
const OOXML: Rules = Rules {
    text_in: &["t"],
    breaks: &["p", "si", "row"],
    spaces: &["tab"],
    newlines: &["br", "cr"],
    open_space: &[],
    skip: &["Fallback"],
};

/// content.xml of odt, ods, odp: all text but tracked changes (deleted text, author and date)
/// and the number of a note (glued to the word before it); a note's body is set apart.
const ODF: Rules = Rules {
    text_in: &[],
    breaks: &["p", "h", "list-item", "table-row"],
    spaces: &["s", "tab", "table-cell", "note"],
    newlines: &["line-break"],
    open_space: &["note"],
    skip: &["tracked-changes", "note-citation"],
};

/// styles.xml of OpenDocument: only the text of the page headers and footers.
const ODF_STYLES: Rules = Rules {
    text_in: &[
        "header",
        "footer",
        "header-left",
        "footer-left",
        "header-first",
        "footer-first",
    ],
    breaks: &["p", "h"],
    spaces: &["s", "tab"],
    newlines: &["line-break"],
    open_space: &[],
    skip: &[],
};

/// Number in `ppt/slides/slide12.xml` (slides in order: 2 before 10).
fn part_number(name: &str) -> u32 {
    let stem = name.rsplit('/').next().unwrap_or(name);
    stem.chars()
        .filter(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse()
        .unwrap_or(0)
}

/// Parts to read, in order, with the rules for each.
fn parts(format: Format, names: &[String]) -> Vec<(String, &'static Rules)> {
    let pick = |pred: &dyn Fn(&str) -> bool| {
        let mut v: Vec<String> = names.iter().filter(|n| pred(n)).cloned().collect();
        v.sort_by_key(|n| (part_number(n), n.clone()));
        v
    };
    let with =
        |v: Vec<String>, r: &'static Rules| v.into_iter().map(|n| (n, r)).collect::<Vec<_>>();
    match format {
        Format::Docx => {
            let mut v = vec!["word/document.xml".to_owned()];
            for p in [
                "word/footnotes.xml",
                "word/endnotes.xml",
                "word/comments.xml",
            ] {
                if names.iter().any(|n| n == p) {
                    v.push(p.to_owned());
                }
            }
            v.extend(pick(&|n| {
                (n.starts_with("word/header") || n.starts_with("word/footer"))
                    && n.ends_with(".xml")
            }));
            with(v, &OOXML)
        }
        Format::Pptx => {
            let mut v = pick(&|n| n.starts_with("ppt/slides/slide") && n.ends_with(".xml"));
            // SmartArt text.
            v.extend(pick(&|n| {
                n.starts_with("ppt/diagrams/data") && n.ends_with(".xml")
            }));
            v.extend(pick(&|n| {
                n.starts_with("ppt/notesSlides/notesSlide") && n.ends_with(".xml")
            }));
            with(v, &OOXML)
        }
        // Read by `xlsx`.
        Format::Xlsx => Vec::new(),
        _ => {
            let mut v = vec![("content.xml".to_owned(), &ODF)];
            if names.iter().any(|n| n == "styles.xml") {
                v.push(("styles.xml".to_owned(), &ODF_STYLES));
            }
            v
        }
    }
}

/// First bytes of an OLE compound file: a password-protected Office Open XML document (or an
/// old binary .doc/.xls/.ppt named as a new one), not a zip.
const CFB_MAGIC: &[u8] = &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];

type Zip<'a> = zip::ZipArchive<std::io::Cursor<&'a [u8]>>;

/// Uncompressed bytes of `part` (None: no such part), counted against `budget`.
fn read_part(
    zip: &mut Zip,
    part: &str,
    budget: &mut u64,
    max: u64,
) -> Result<Option<Vec<u8>>, String> {
    let Ok(entry) = zip.by_name(part) else {
        return Ok(None);
    };
    let mut data = Vec::new();
    entry
        .take(*budget + 1)
        .read_to_end(&mut data)
        .map_err(|e| format!("unzip {part}: {e}"))?;
    if data.len() as u64 > *budget {
        return Err(format!("unzipped size over {max} bytes"));
    }
    *budget -= data.len() as u64;
    Ok(Some(data))
}

pub fn extract(bytes: &[u8], format: Format, l: &Limits, out: &mut TextOut) -> Result<(), String> {
    if bytes.starts_with(CFB_MAGIC) {
        return Err("password-protected document (or an old binary Office file)".into());
    }
    let mut zip =
        zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| format!("zip: {e}"))?;
    if zip.len() > MAX_ENTRIES {
        return Err(format!("zip: {} entries", zip.len()));
    }
    let names: Vec<String> = zip
        .file_names()
        .filter_map(|n| n.ok().map(|n| n.into_owned()))
        .collect();
    let mut budget = l.max_unzipped;
    if format == Format::Xlsx {
        return xlsx(&mut zip, &names, l, &mut budget, out);
    }
    for (part, rules) in parts(format, &names) {
        if out.full() || budget == 0 {
            break;
        }
        let Some(data) = read_part(&mut zip, &part, &mut budget, l.max_unzipped)? else {
            continue;
        };
        xml_text(&data, rules, out).map_err(|e| format!("{part}: {e}"))?;
        out.newline();
    }
    Ok(())
}

/// xlsx: the sheets row by row, each cell's value (shared strings looked up, numbers as
/// written in the file, inline strings, formula results), cells apart, a row per line; booleans
/// and errors left out.
fn xlsx(
    zip: &mut Zip,
    names: &[String],
    l: &Limits,
    budget: &mut u64,
    out: &mut TextOut,
) -> Result<(), String> {
    let shared = match read_part(zip, "xl/sharedStrings.xml", budget, l.max_unzipped)? {
        Some(d) => shared_strings(&d).map_err(|e| format!("xl/sharedStrings.xml: {e}"))?,
        None => Vec::new(),
    };
    let mut sheets: Vec<String> = names
        .iter()
        .filter(|n| {
            // `sheet1.xml`, also `Sheet2.xml` (some producers); not `_rels/…`.
            n.strip_prefix("xl/worksheets/")
                .is_some_and(|f| !f.contains('/') && f.ends_with(".xml"))
        })
        .cloned()
        .collect();
    sheets.sort_by_key(|n| (part_number(n), n.clone()));
    let before = out.text.len();
    for part in sheets {
        if out.full() || *budget == 0 {
            break;
        }
        let Some(data) = read_part(zip, &part, budget, l.max_unzipped)? else {
            continue;
        };
        sheet_text(&data, &shared, out).map_err(|e| format!("{part}: {e}"))?;
        out.newline();
    }
    // No cell text (no sheet, or sheets that do not refer to their strings): the strings.
    if out.text[before..].trim().is_empty() {
        for t in &shared {
            if out.full() {
                break;
            }
            out.push(t);
            out.newline();
        }
    }
    Ok(())
}

/// Text of each `<si>` of sharedStrings.xml (its `<t>` runs; phonetic runs `<rPh>` left out).
fn shared_strings(data: &[u8]) -> Result<Vec<String>, String> {
    let mut reader = quick_xml::Reader::from_reader(data);
    let mut buf = Vec::new();
    let mut v = Vec::new();
    let mut cur = String::new();
    let (mut in_t, mut in_rph) = (false, false);
    loop {
        match reader
            .read_event_into(&mut buf)
            .map_err(|e| format!("xml: {e}"))?
        {
            Event::Start(e) => match e.local_name().as_ref() {
                "t" => in_t = true,
                "rPh" => in_rph = true,
                _ => {}
            },
            Event::End(e) => match e.local_name().as_ref() {
                "t" => in_t = false,
                "rPh" => in_rph = false,
                "si" => v.push(std::mem::take(&mut cur)),
                _ => {}
            },
            Event::Empty(e) if e.local_name().as_ref() == "si" => v.push(String::new()),
            Event::Text(t) if in_t && !in_rph => cur.push_str(&t.xml10_content()),
            Event::GeneralRef(g) if in_t && !in_rph => {
                if let Some(c) = general_ref(g) {
                    cur.push(c);
                }
            }
            Event::Eof => break,
            _ => {}
        }
        buf.clear();
    }
    Ok(v)
}

fn sheet_text(data: &[u8], shared: &[String], out: &mut TextOut) -> Result<(), String> {
    let mut reader = quick_xml::Reader::from_reader(data);
    let mut buf = Vec::new();
    let mut kind: Option<String> = None;
    let mut val = String::new();
    let mut in_val = false;
    loop {
        match reader
            .read_event_into(&mut buf)
            .map_err(|e| format!("xml: {e}"))?
        {
            Event::Start(e) => match e.local_name().as_ref() {
                "c" => {
                    kind = e
                        .try_get_attribute("t")
                        .ok()
                        .flatten()
                        .map(|a| a.value.into_owned());
                    val.clear();
                }
                "v" | "t" => in_val = true,
                _ => {}
            },
            Event::End(e) => match e.local_name().as_ref() {
                "v" | "t" => in_val = false,
                "c" => {
                    let text = match kind.as_deref() {
                        Some("s") => val
                            .trim()
                            .parse::<usize>()
                            .ok()
                            .and_then(|i| shared.get(i))
                            .cloned(),
                        Some("b") | Some("e") => None,
                        _ => Some(std::mem::take(&mut val)),
                    };
                    if let Some(t) = text.filter(|t| !t.trim().is_empty()) {
                        out.push(&t);
                        out.space();
                    }
                    val.clear();
                }
                "row" => out.newline(),
                _ => {}
            },
            Event::Text(t) if in_val => val.push_str(&t.xml10_content()),
            Event::GeneralRef(g) if in_val => {
                if let Some(c) = general_ref(g) {
                    val.push(c);
                }
            }
            Event::Eof => break,
            _ => {}
        }
        if out.full() {
            break;
        }
        buf.clear();
    }
    Ok(())
}

fn general_ref(g: quick_xml::events::BytesRef) -> Option<char> {
    match g.resolve_char_ref() {
        Ok(Some(c)) => Some(c),
        _ => match g.into_inner().as_ref() {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => None,
        },
    }
}

fn xml_text(data: &[u8], r: &Rules, out: &mut TextOut) -> Result<(), String> {
    let mut reader = quick_xml::Reader::from_reader(data);
    let mut buf = Vec::new();
    // Depth inside a text element (`text_in`), or always "inside" when it is empty.
    let mut inside = 0u32;
    // Depth inside a skipped element (`skip`).
    let mut skipping = 0u32;
    let all = r.text_in.is_empty();
    loop {
        let ev = reader
            .read_event_into(&mut buf)
            .map_err(|e| format!("xml: {e}"))?;
        match ev {
            Event::Start(e) => {
                let n = e.local_name();
                if skipping > 0 || r.skip.contains(&n.as_ref()) {
                    skipping += 1;
                } else {
                    if r.text_in.contains(&n.as_ref()) {
                        inside += 1;
                    }
                    if r.open_space.contains(&n.as_ref()) {
                        out.space();
                    }
                }
            }
            Event::End(_) if skipping > 0 => skipping -= 1,
            Event::End(e) => {
                let n = e.local_name();
                if r.text_in.contains(&n.as_ref()) {
                    inside = inside.saturating_sub(1);
                }
                if r.breaks.contains(&n.as_ref()) {
                    out.newline();
                } else if r.spaces.contains(&n.as_ref()) {
                    out.space();
                }
            }
            _ if skipping > 0 => {}
            Event::Empty(e) => {
                let n = e.local_name();
                if r.spaces.contains(&n.as_ref()) {
                    out.space();
                } else if r.newlines.contains(&n.as_ref()) || r.breaks.contains(&n.as_ref()) {
                    out.newline();
                }
            }
            Event::Text(t) if all || inside > 0 => {
                out.push(&t.xml10_content());
            }
            Event::CData(t) if all || inside > 0 => {
                out.push(&t.xml10_content());
            }
            Event::GeneralRef(g) if all || inside > 0 => {
                if let Some(c) = general_ref(g) {
                    out.push(c.encode_utf8(&mut [0; 4]));
                }
            }
            Event::Eof => break,
            _ => {}
        }
        if out.full() {
            break;
        }
        buf.clear();
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Write;

    /// Writes a zip with these (name, content) entries.
    pub(crate) fn zip_file(path: &std::path::Path, entries: &[(&str, &str)]) {
        let f = std::fs::File::create(path).unwrap();
        let mut z = zip::ZipWriter::new(f);
        for (n, c) in entries {
            z.start_file(*n, zip::write::SimpleFileOptions::default())
                .unwrap();
            z.write_all(c.as_bytes()).unwrap();
        }
        z.finish().unwrap();
    }

    fn run(
        name: &str,
        format: Format,
        entries: &[(&str, &str)],
        l: &Limits,
    ) -> Result<String, String> {
        let p = std::env::temp_dir().join(format!("twake-office-{}-{name}", std::process::id()));
        zip_file(&p, entries);
        let mut o = TextOut::new(l.max_text);
        let r = extract(&std::fs::read(&p).unwrap(), format, l, &mut o);
        let _ = std::fs::remove_file(&p);
        r.map(|_| o.text.trim().to_owned())
    }

    #[test]
    fn docx_paragraphs_tabs_and_entities() {
        let doc = r#"<?xml version="1.0"?><w:document xmlns:w="w"><w:body>
            <w:p><w:r><w:t>Facture</w:t></w:r><w:r><w:tab/><w:t xml:space="preserve">d&apos;électricité </w:t></w:r></w:p>
            <w:p><w:r><w:t>R&amp;D</w:t></w:r></w:p><w:sectPr/></w:body></w:document>"#;
        let t = run(
            "a.docx",
            Format::Docx,
            &[("word/document.xml", doc)],
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(t, "Facture d'électricité \nR&D");
    }

    #[test]
    fn pptx_slides_in_numeric_order() {
        let s = |t: &str| {
            format!(
                r#"<p:sld xmlns:a="a" xmlns:p="p"><a:p><a:r><a:t>{t}</a:t></a:r></a:p></p:sld>"#
            )
        };
        let (s2, s10) = (s("deux"), s("dix"));
        let t = run(
            "a.pptx",
            Format::Pptx,
            &[
                ("ppt/slides/slide10.xml", &s10),
                ("ppt/slides/slide2.xml", &s2),
            ],
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(t, "deux\n\ndix".replace("\n\n", "\n"));
    }

    #[test]
    fn xlsx_rows_in_order_with_numbers_and_inline_strings() {
        let ss = r#"<sst><si><t>Budget</t></si><si><r><t>Total </t></r><r><t>2026</t></r><rPh><t>ふりがな</t></rPh></si><si><t>R&amp;D</t></si></sst>"#;
        let sheet = r#"<worksheet><sheetData>
            <row><c t="s"><v>0</v></c><c t="s"><v>2</v></c></row>
            <row><c t="s"><v>1</v></c><c><v>42.5</v></c><c t="inlineStr"><is><t>note</t></is></c><c t="inlineStr"><is><t>suite</t></is></c><c t="b"><v>1</v></c><c t="str"><f>A1</f><v>calculé</v></c></row>
            </sheetData></worksheet>"#;
        let t = run(
            "a.xlsx",
            Format::Xlsx,
            &[
                ("xl/sharedStrings.xml", ss),
                ("xl/worksheets/sheet1.xml", sheet),
            ],
            &Limits::default(),
        )
        .unwrap();
        let lines: Vec<&str> = t.lines().map(str::trim).collect();
        assert_eq!(lines, ["Budget R&D", "Total 2026 42.5 note suite calculé"]);
    }

    #[test]
    fn xlsx_capitalised_sheet_names_and_strings_without_cells() {
        let ss = r#"<sst><si><t>Libellé</t></si></sst>"#;
        let sheet = r#"<worksheet><sheetData><row><c t="s"><v>0</v></c><c><v>7</v></c></row></sheetData></worksheet>"#;
        let t = run(
            "c.xlsx",
            Format::Xlsx,
            &[
                ("xl/sharedStrings.xml", ss),
                ("xl/worksheets/Sheet2.xml", sheet),
            ],
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(t, "Libellé 7");
        let empty = r#"<worksheet><sheetData/></worksheet>"#;
        let t = run(
            "d.xlsx",
            Format::Xlsx,
            &[
                ("xl/sharedStrings.xml", ss),
                ("xl/worksheets/sheet1.xml", empty),
            ],
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(t, "Libellé");
    }

    #[test]
    fn docx_headers_footers_once_each_text_box() {
        let doc = r#"<w:document xmlns:w="w" xmlns:mc="mc"><w:body><w:p><w:r><w:t>Corps</w:t></w:r></w:p>
            <mc:AlternateContent><mc:Choice><w:p><w:r><w:t>Encadré</w:t></w:r></w:p></mc:Choice>
            <mc:Fallback><w:p><w:r><w:t>Encadré</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></w:body></w:document>"#;
        let hdr = r#"<w:hdr xmlns:w="w"><w:p><w:r><w:t>Confidentiel</w:t></w:r></w:p></w:hdr>"#;
        let t = run(
            "h.docx",
            Format::Docx,
            &[("word/document.xml", doc), ("word/header1.xml", hdr)],
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(t.matches("Encadré").count(), 1, "{t:?}");
        assert!(t.contains("Confidentiel"), "{t:?}");
    }

    #[test]
    fn odt_without_tracked_changes_note_apart_and_page_header() {
        let c = r#"<office:document-content xmlns:office="o" xmlns:text="t"><office:body><office:text>
            <text:tracked-changes><text:changed-region><text:deletion><office:change-info><dc:creator>Bart</dc:creator></office:change-info><text:p>supprimé</text:p></text:deletion></text:changed-region></text:tracked-changes>
            <text:p>rather<text:note><text:note-citation>1</text:note-citation><text:note-body><text:p>A footnote</text:p></text:note-body></text:note> difficult</text:p>
            </office:text></office:body></office:document-content>"#;
        let st = r#"<office:document-styles xmlns:office="o" xmlns:style="s" xmlns:text="t" xmlns:number="n">
            <number:date-style><number:text>/</number:text></number:date-style>
            <office:master-styles><style:master-page><style:header><text:p>En-tête du rapport</text:p></style:header></style:master-page></office:master-styles></office:document-styles>"#;
        let t = run(
            "n.odt",
            Format::Odf,
            &[("content.xml", c), ("styles.xml", st)],
            &Limits::default(),
        )
        .unwrap();
        assert!(!t.contains("supprimé") && !t.contains("Bart"), "{t:?}");
        assert!(
            !t.contains("rather1") && t.contains("rather A footnote"),
            "{t:?}"
        );
        assert!(
            t.contains("En-tête du rapport") && !t.contains('/'),
            "{t:?}"
        );
    }

    #[test]
    fn password_protected_ooxml_is_named() {
        let mut o = TextOut::new(100);
        let mut b = CFB_MAGIC.to_vec();
        b.extend_from_slice(&[0; 64]);
        let e = extract(&b, Format::Docx, &Limits::default(), &mut o).unwrap_err();
        assert!(e.contains("password-protected"), "{e}");
    }

    #[test]
    fn odt_text() {
        let c = r#"<office:document-content xmlns:office="o" xmlns:text="t"><office:body><office:text>
            <text:h>Titre</text:h><text:p>Un<text:s/>mot<text:tab/>et <text:span>la suite</text:span></text:p>
            </office:text></office:body></office:document-content>"#;
        let t = run(
            "a.odt",
            Format::Odf,
            &[("content.xml", c)],
            &Limits::default(),
        )
        .unwrap();
        assert!(t.contains("Titre"), "{t:?}");
        assert!(t.contains("Un mot et la suite"), "{t:?}");
    }

    #[test]
    fn zip_bomb_is_refused() {
        let big = "a".repeat(10_000);
        let l = Limits {
            max_unzipped: 1_000,
            ..Limits::default()
        };
        let doc = format!("<w:document><w:p><w:t>{big}</w:t></w:p></w:document>");
        let r = run(
            "bomb.docx",
            Format::Docx,
            &[("word/document.xml", &doc)],
            &l,
        );
        assert!(r.unwrap_err().contains("unzipped size"));
    }

    #[test]
    fn not_a_zip_is_an_error() {
        let mut o = TextOut::new(100);
        assert!(
            extract(
                b"PK\x03\x04garbage",
                Format::Docx,
                &Limits::default(),
                &mut o
            )
            .is_err()
        );
    }
}
