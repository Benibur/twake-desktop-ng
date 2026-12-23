//! HTML and XML: text nodes, without the content of `script` and `style`, entities decoded,
//! a line break after block elements. A tolerant scanner, not a parser: malformed markup gives
//! some noise, never an error.

use super::TextOut;

const BLOCKS: &[&str] = &[
    "p",
    "div",
    "br",
    "li",
    "tr",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "title",
    "section",
    "article",
    "header",
    "footer",
    "blockquote",
    "pre",
    "table",
    "ul",
    "ol",
    "dd",
    "dt",
];

/// `html`: skip `script`, `style`, `head` metadata other than `title`.
pub fn extract(src: &str, out: &mut TextOut, html: bool) {
    let b = src.as_bytes();
    let mut i = 0;
    let mut text_start = 0;
    let mut skip_until: Option<&'static str> = None;
    while i < b.len() && !out.full() {
        if b[i] != b'<' {
            i += 1;
            continue;
        }
        if skip_until.is_none() && text_start < i {
            emit(&src[text_start..i], out);
        }
        // Comment, CDATA or declaration.
        if src[i..].starts_with("<!--") {
            i = src[i..].find("-->").map_or(b.len(), |e| i + e + 3);
            text_start = i;
            continue;
        }
        if src[i..].starts_with("<![CDATA[") {
            let end = src[i..].find("]]>").map_or(b.len(), |e| i + e);
            if skip_until.is_none() {
                if !html {
                    out.space();
                }
                out.push(&src[i + 9..end]);
            }
            i = (end + 3).min(b.len());
            text_start = i;
            continue;
        }
        let end = src[i..].find('>').map_or(b.len(), |e| i + e);
        let tag = &src[i + 1..end];
        let closing = tag.starts_with('/');
        let name: String = tag
            .trim_start_matches('/')
            .chars()
            .take_while(|c| c.is_alphanumeric() || *c == ':' || *c == '-')
            .collect::<String>()
            .to_ascii_lowercase();
        let local = name.rsplit(':').next().unwrap_or("");
        match skip_until {
            Some(s) if closing && local == s => skip_until = None,
            Some(_) => {}
            None if html
                && !closing
                && (local == "script" || local == "style")
                && !tag.ends_with('/') =>
            {
                skip_until = Some(if local == "script" { "script" } else { "style" });
            }
            None => {
                // HTML inline markup (`<b>mot</b>s` is one word): nothing, the source whitespace
                // around it is kept by `emit`; in XML every element separates words.
                if BLOCKS.contains(&local) {
                    out.newline();
                } else if !html {
                    out.space();
                }
            }
        }
        i = (end + 1).min(b.len());
        text_start = i;
    }
    if skip_until.is_none() && text_start < b.len() && !out.full() {
        emit(&src[text_start..], out);
    }
}

fn emit(raw: &str, out: &mut TextOut) {
    let t = decode_entities(raw);
    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    if !t.is_empty() {
        if !out.text.is_empty()
            && !out.text.ends_with(char::is_whitespace)
            && raw.starts_with(char::is_whitespace)
        {
            out.push(" ");
        }
        out.push(&t);
        if raw.ends_with(char::is_whitespace) {
            out.push(" ");
        }
    }
}

/// `&amp;` `&lt;` ... `&#233;` `&#xE9;` and the common Latin-1 names.
pub fn decode_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_owned();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(p) = rest.find('&') {
        out.push_str(&rest[..p]);
        rest = &rest[p..];
        let Some(semi) = rest[..rest.len().min(12)].find(';') else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let ent = &rest[1..semi];
        let c = if let Some(n) = ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
            u32::from_str_radix(n, 16).ok().and_then(char::from_u32)
        } else if let Some(n) = ent.strip_prefix('#') {
            n.parse().ok().and_then(char::from_u32)
        } else {
            named(ent)
        };
        match c {
            Some(c) => {
                out.push(c);
                rest = &rest[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn named(e: &str) -> Option<char> {
    Some(match e {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => ' ',
        "eacute" => 'é',
        "egrave" => 'è',
        "ecirc" => 'ê',
        "euml" => 'ë',
        "agrave" => 'à',
        "acirc" => 'â',
        "ccedil" => 'ç',
        "icirc" => 'î',
        "iuml" => 'ï',
        "ocirc" => 'ô',
        "ugrave" => 'ù',
        "ucirc" => 'û',
        "uuml" => 'ü',
        "Eacute" => 'É',
        "Egrave" => 'È',
        "Agrave" => 'À',
        "Ccedil" => 'Ç',
        "oelig" => 'œ',
        "laquo" => '«',
        "raquo" => '»',
        "rsquo" => '\u{2019}',
        "lsquo" => '\u{2018}',
        "ldquo" => '\u{201C}',
        "rdquo" => '\u{201D}',
        "hellip" => '…',
        "ndash" => '–',
        "mdash" => '—',
        "euro" => '€',
        "copy" => '©',
        "deg" => '°',
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(src: &str, html: bool) -> String {
        let mut o = TextOut::new(10_000);
        extract(src, &mut o, html);
        o.text.trim().to_owned()
    }

    #[test]
    fn keeps_text_drops_scripts_and_decodes_entities() {
        let h = "<html><head><title>Facture</title><style>p{color:red}</style>\
                 <script>var x = '<p>';</script></head><body><p>L&#39;&eacute;t&eacute; \
                 <b>2026</b> &amp; plus</p><!-- secret --><div>Fin&nbsp;!</div></body></html>";
        assert_eq!(run(h, true), "Facture\nL'été 2026 & plus\nFin !");
    }

    #[test]
    fn xml_text_nodes_and_cdata() {
        assert_eq!(
            run("<a><b>un</b><c><![CDATA[deux <x>]]></c></a>", false),
            "un deux <x>"
        );
    }

    #[test]
    fn malformed_markup_does_not_fail() {
        assert_eq!(run("texte <non fermé", true), "texte");
        assert_eq!(decode_entities("a & b &zz; &#xZZ;"), "a & b &zz; &#xZZ;");
    }
}
