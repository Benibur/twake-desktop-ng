//! Office Open XML (docx, xlsx, pptx) and OpenDocument (odt, ods, odp): text nodes of the XML
//! parts of the zip. Zip bombs: at most [`MAX_ENTRIES`] entries, and the uncompressed bytes read
//! are counted against [`Limits::max_unzipped`] (the sizes declared by the archive are not
//! trusted).

use super::{Format, Limits, TextOut};
use quick_xml::events::Event;
use std::io::Read;
use std::path::Path;

const MAX_ENTRIES: usize = 20_000;

/// How to read the text of one kind of XML part.
struct Rules {
    /// Text is kept only inside these elements (local names); empty: all text.
    text_in: &'static [&'static str],
    /// End of these elements: line break.
    breaks: &'static [&'static str],
    /// These (empty) elements: a space.
    spaces: &'static [&'static str],
    /// These (empty) elements: a line break.
    newlines: &'static [&'static str],
}

const OOXML: Rules = Rules {
    text_in: &["t"],
    breaks: &["p", "si", "row"],
    spaces: &["tab"],
    newlines: &["br", "cr"],
};

const ODF: Rules = Rules {
    text_in: &[],
    breaks: &["p", "h", "list-item", "table-row"],
    spaces: &["s", "tab", "table-cell"],
    newlines: &["line-break"],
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

/// Parts to read, in order.
fn parts(format: Format, names: &[String]) -> Vec<String> {
    let pick = |pred: &dyn Fn(&str) -> bool| {
        let mut v: Vec<String> = names.iter().filter(|n| pred(n)).cloned().collect();
        v.sort_by_key(|n| (part_number(n), n.clone()));
        v
    };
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
            v
        }
        Format::Pptx => {
            let mut v = pick(&|n| n.starts_with("ppt/slides/slide") && n.ends_with(".xml"));
            v.extend(pick(&|n| {
                n.starts_with("ppt/notesSlides/notesSlide") && n.ends_with(".xml")
            }));
            v
        }
        Format::Xlsx => {
            let mut v = vec!["xl/sharedStrings.xml".to_owned()];
            v.extend(pick(&|n| {
                n.starts_with("xl/worksheets/sheet") && n.ends_with(".xml")
            }));
            v
        }
        _ => vec!["content.xml".to_owned()],
    }
}

pub fn extract(path: &Path, format: Format, l: &Limits, out: &mut TextOut) -> Result<(), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("stat: {e}"))?;
    if meta.len() > l.max_input {
        return Err(format!("larger than {} bytes", l.max_input));
    }
    let f = std::fs::File::open(path).map_err(|e| format!("open: {e}"))?;
    let mut zip = zip::ZipArchive::new(f).map_err(|e| format!("zip: {e}"))?;
    if zip.len() > MAX_ENTRIES {
        return Err(format!("zip: {} entries", zip.len()));
    }
    let names: Vec<String> = zip
        .file_names()
        .filter_map(|n| n.ok().map(|n| n.into_owned()))
        .collect();
    let rules = if format == Format::Odf { &ODF } else { &OOXML };
    let mut budget = l.max_unzipped;
    for part in parts(format, &names) {
        if out.full() || budget == 0 {
            break;
        }
        let Ok(entry) = zip.by_name(&part) else {
            continue; // e.g. no sharedStrings.xml
        };
        let mut data = Vec::new();
        entry
            .take(budget + 1)
            .read_to_end(&mut data)
            .map_err(|e| format!("unzip {part}: {e}"))?;
        if data.len() as u64 > budget {
            return Err(format!("unzipped size over {} bytes", l.max_unzipped));
        }
        budget -= data.len() as u64;
        xml_text(&data, rules, out).map_err(|e| format!("{part}: {e}"))?;
        out.newline();
    }
    Ok(())
}

fn xml_text(data: &[u8], r: &Rules, out: &mut TextOut) -> Result<(), String> {
    let mut reader = quick_xml::Reader::from_reader(data);
    let mut buf = Vec::new();
    // Depth inside a text element (`text_in`), or always "inside" when it is empty.
    let mut inside = 0u32;
    let all = r.text_in.is_empty();
    loop {
        let ev = reader
            .read_event_into(&mut buf)
            .map_err(|e| format!("xml: {e}"))?;
        match ev {
            Event::Start(e) => {
                if r.text_in.contains(&e.local_name().as_ref()) {
                    inside += 1;
                }
            }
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
                let c = match g.resolve_char_ref() {
                    Ok(Some(c)) => Some(c),
                    _ => match g.into_inner().as_ref() {
                        "amp" => Some('&'),
                        "lt" => Some('<'),
                        "gt" => Some('>'),
                        "quot" => Some('"'),
                        "apos" => Some('\''),
                        _ => None,
                    },
                };
                if let Some(c) = c {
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
    pub(crate) fn zip_file(path: &Path, entries: &[(&str, &str)]) {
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
        let r = extract(&p, format, l, &mut o);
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
    fn xlsx_shared_strings() {
        let ss =
            r#"<sst><si><t>Budget</t></si><si><r><t>Total </t></r><r><t>2026</t></r></si></sst>"#;
        let sheet = r#"<worksheet><sheetData><row><c><v>42</v></c><c t="inlineStr"><is><t>note</t></is></c></row></sheetData></worksheet>"#;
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
        assert_eq!(t, "Budget\nTotal 2026\n\nnote".replace("\n\n", "\n"));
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
        let p = std::env::temp_dir().join(format!("twake-office-{}-bad.docx", std::process::id()));
        std::fs::write(&p, b"PK\x03\x04garbage").unwrap();
        let mut o = TextOut::new(100);
        assert!(extract(&p, Format::Docx, &Limits::default(), &mut o).is_err());
        let _ = std::fs::remove_file(&p);
    }
}
