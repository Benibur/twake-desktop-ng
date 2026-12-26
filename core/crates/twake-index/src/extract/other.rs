//! PDF (text layer), RTF and e-mail.

use super::TextOut;

/// Text layer of a PDF (scanned PDFs have none: OCR is a later step, P18), read by MuPDF (ADR 034):
/// page by page (a broken page is skipped, not the whole file), words cut at line ends joined
/// again by MuPDF itself.
pub fn pdf(bytes: &[u8], out: &mut TextOut) -> Result<(), String> {
    use mupdf::{Document, TextPageFlags};
    let doc = Document::from_bytes(bytes, "application/pdf").map_err(|e| format!("pdf: {e}"))?;
    if doc.needs_password().unwrap_or(false) {
        return Err("password-protected PDF".into());
    }
    let pages = doc.page_count().map_err(|e| format!("pdf: {e}"))?;
    if pages == 0 {
        // MuPDF repairs what it can; nothing left of a broken file.
        return Err("pdf: no page (damaged file)".into());
    }
    let mut read = 0;
    let mut last_err = None;
    for i in 0..pages {
        if out.full() {
            break;
        }
        match doc
            .load_page(i)
            .and_then(|p| p.to_text_page(TextPageFlags::DEHYPHENATE))
            .and_then(|t| t.to_text())
        {
            Ok(t) => {
                out.push(&t);
                out.newline();
                read += 1;
            }
            Err(e) => last_err = Some(e),
        }
    }
    match last_err {
        Some(e) if read == 0 => Err(format!("pdf: {e}")),
        _ => Ok(()),
    }
}

/// RTF: text outside control words and destinations (`{\*...}`, font and colour tables,
/// pictures); `\par` and `\line` break lines, `\'e9` is a Windows-1252 byte, `\u233?` a char.
pub fn rtf(bytes: &[u8], out: &mut TextOut) {
    const SKIP: &[&str] = &[
        "fonttbl",
        "colortbl",
        "stylesheet",
        "info",
        "pict",
        "header",
        "footer",
        "listtable",
        "listoverridetable",
        "rsidtbl",
        "generator",
        "xmlnstbl",
        "themedata",
        "datastore",
        "latentstyles",
        "object",
        "fldinst",
    ];
    let mut i = 0;
    // Group depth, and the depth at which skipping started (None: not skipping).
    let mut depth = 0usize;
    let mut skip_from: Option<usize> = None;
    // Chars to drop after a \uN (the ANSI fallback, \uc1 by default).
    let mut uc = 1usize;
    let mut drop = 0usize;
    let mut bytes_1252: Vec<u8> = Vec::new();
    let flush = |b: &mut Vec<u8>, out: &mut TextOut| {
        if !b.is_empty() {
            out.push(&encoding_rs::WINDOWS_1252.decode(b).0);
            b.clear();
        }
    };
    while i < bytes.len() && !out.full() {
        let c = bytes[i];
        match c {
            b'{' => {
                depth += 1;
                if skip_from.is_none() && bytes[i + 1..].starts_with(b"\\*") {
                    skip_from = Some(depth);
                }
                i += 1;
            }
            b'}' => {
                if skip_from == Some(depth) {
                    skip_from = None;
                }
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b'\\' => {
                i += 1;
                let Some(&n) = bytes.get(i) else { break };
                if n == b'\'' {
                    if let Some(h) = bytes.get(i + 1..i + 3)
                        && let Ok(v) = u8::from_str_radix(&String::from_utf8_lossy(h), 16)
                        && skip_from.is_none()
                    {
                        if drop > 0 {
                            drop -= 1;
                        } else {
                            bytes_1252.push(v);
                        }
                    }
                    i += 3;
                    continue;
                }
                if !n.is_ascii_alphabetic() {
                    // Control symbol: \\ \{ \} \~ (nbsp) \- (soft hyphen) ...
                    if skip_from.is_none() {
                        match n {
                            b'\\' | b'{' | b'}' => bytes_1252.push(n),
                            b'~' => bytes_1252.push(b' '),
                            _ => {}
                        }
                    }
                    i += 1;
                    continue;
                }
                let start = i;
                while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
                    i += 1;
                }
                let word = std::str::from_utf8(&bytes[start..i]).unwrap_or("");
                let nstart = i;
                if i < bytes.len() && (bytes[i] == b'-' || bytes[i].is_ascii_digit()) {
                    i += 1;
                    while i < bytes.len() && bytes[i].is_ascii_digit() {
                        i += 1;
                    }
                }
                let num: Option<i64> = std::str::from_utf8(&bytes[nstart..i])
                    .ok()
                    .and_then(|s| s.parse().ok());
                if i < bytes.len() && bytes[i] == b' ' {
                    i += 1; // the delimiter space belongs to the control word
                }
                if SKIP.contains(&word) && skip_from.is_none() {
                    skip_from = Some(depth);
                    continue;
                }
                if skip_from.is_some() {
                    continue;
                }
                match word {
                    "par" | "line" | "sect" | "page" | "row" => {
                        flush(&mut bytes_1252, out);
                        out.newline();
                    }
                    "tab" | "cell" => {
                        flush(&mut bytes_1252, out);
                        out.space();
                    }
                    "uc" => uc = num.unwrap_or(1).max(0) as usize,
                    "u" => {
                        flush(&mut bytes_1252, out);
                        let v = num.unwrap_or(0);
                        let v = if v < 0 { v + 65536 } else { v };
                        if let Some(ch) = char::from_u32(v as u32) {
                            out.push(ch.encode_utf8(&mut [0; 4]));
                        }
                        drop = uc;
                    }
                    _ => {}
                }
            }
            b'\r' | b'\n' => i += 1,
            _ => {
                if skip_from.is_none() {
                    if drop > 0 {
                        drop -= 1;
                    } else {
                        bytes_1252.push(c);
                    }
                }
                i += 1;
            }
        }
    }
    flush(&mut bytes_1252, out);
}

/// E-mail: subject, sender, recipients, date, and the text parts (HTML when there is no plain
/// text). Attachments are not read (later step).
pub fn eml(bytes: &[u8], out: &mut TextOut) -> Result<(), String> {
    use mailparse::MailHeaderMap;
    let m = mailparse::parse_mail(bytes).map_err(|e| format!("eml: {e}"))?;
    for h in ["Subject", "From", "To", "Cc", "Date"] {
        if let Some(v) = m.headers.get_first_value(h) {
            out.push(&v);
            out.newline();
        }
    }
    let mut plain = Vec::new();
    let mut html = Vec::new();
    collect_parts(&m, &mut plain, &mut html, 0);
    let use_html = plain.is_empty();
    for body in if use_html { html } else { plain } {
        if use_html {
            super::html::extract(&body, out, true);
        } else {
            out.push(&body);
        }
        out.newline();
    }
    Ok(())
}

fn collect_parts(
    m: &mailparse::ParsedMail<'_>,
    plain: &mut Vec<String>,
    html: &mut Vec<String>,
    depth: usize,
) {
    if depth > 16 {
        return;
    }
    let disp = m.get_content_disposition();
    if disp.disposition == mailparse::DispositionType::Attachment {
        return;
    }
    if m.subparts.is_empty() {
        let ct = m.ctype.mimetype.to_ascii_lowercase();
        if (ct == "text/plain" || ct == "text/html")
            && let Ok(b) = m.get_body()
        {
            if ct == "text/plain" {
                plain.push(b)
            } else {
                html.push(b)
            }
        }
        return;
    }
    for p in &m.subparts {
        collect_parts(p, plain, html, depth + 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rtf_text(s: &[u8]) -> String {
        let mut o = TextOut::new(10_000);
        rtf(s, &mut o);
        o.text.trim().to_owned()
    }

    #[test]
    fn rtf_text_accents_and_unicode() {
        let s = br"{\rtf1\ansi\ansicpg1252{\fonttbl{\f0 Arial;}}{\colortbl;\red0\green0\blue0;}{\*\generator Word;}\f0\fs24 Facture d\'e9t\'e9\par Total : 12\~\u8364? \{ok\}}";
        assert_eq!(
            rtf_text(s),
            "Facture d\u{e9}t\u{e9}\nTotal : 12 \u{20ac} {ok}"
        );
    }

    #[test]
    fn eml_headers_and_plain_text_not_attachments() {
        let m = "Subject: =?UTF-8?Q?R=C3=A9union?= budget\r\nFrom: Alice <a@example.org>\r\nTo: bob@example.org\r\n\
                 MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=XX\r\n\r\n\
                 --XX\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n\
                 Le comit=C3=A9 se r=C3=A9unit jeudi.\r\n\
                 --XX\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=secret.txt\r\n\r\npiece jointe\r\n--XX--\r\n";
        let mut o = TextOut::new(10_000);
        eml(m.as_bytes(), &mut o).unwrap();
        assert!(o.text.contains("Réunion budget"), "{}", o.text);
        assert!(o.text.contains("Le comité se réunit jeudi."), "{}", o.text);
        assert!(!o.text.contains("piece jointe"));
    }

    #[test]
    fn malformed_pdf_is_an_error_not_a_crash() {
        let mut o = TextOut::new(100);
        assert!(pdf(b"%PDF-1.4\n1 0 obj << /Type /Catalog >>\ntrailer", &mut o).is_err());
    }

    /// A one-page PDF drawing `content` with Helvetica, not embedded (one of the 14 standard fonts).
    fn pdf_page(content: &str) -> Vec<u8> {
        let objs = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_owned(),
            format!("<< /Length {} >>\nstream\n{content}\nendstream", content.len()),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_owned(),
        ];
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (i, o) in objs.iter().enumerate() {
            offsets.push(out.len());
            out.extend(format!("{} 0 obj\n{o}\nendobj\n", i + 1).bytes());
        }
        let xref = out.len();
        out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).bytes());
        for o in offsets {
            out.extend(format!("{o:010} 00000 n \n").bytes());
        }
        out.extend(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                objs.len() + 1
            )
            .bytes(),
        );
        out
    }

    #[test]
    fn pdf_text_with_a_standard_font_and_a_word_cut_at_the_line_end() {
        let c = "BT /F1 12 Tf 72 720 Td (La probabi-) Tj 0 -14 Td (lit\\351 du comit\\351 de pilotage) Tj ET";
        let mut o = TextOut::new(10_000);
        pdf(&pdf_page(c), &mut o).unwrap();
        assert!(
            o.text.contains("probabilité du comité de pilotage"),
            "{:?}",
            o.text
        );
    }
}
