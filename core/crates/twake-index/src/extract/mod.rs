//! Text of a file, for the index. Runs in the extractor child process ([`crate::sandbox`]): the
//! files are not trusted (malformed PDF, zip bombs); every reader here is also bounded on its
//! own (input size, unzipped size, number of zip entries, text size).
//!
//! Formats (v1): plain text and code, Markdown, CSV ([`text`]); HTML and XML ([`html`]); PDF
//! text layer; Office Open XML (docx, xlsx, pptx) and OpenDocument (odt, ods, odp) ([`office`]);
//! RTF and e-mail (eml) ([`other`]). Anything else is not read (images, archives, media...).

pub mod html;
pub mod office;
pub mod other;
pub mod text;

/// Limits of one extraction (spec § 5: 100 MB of file, 2 MB of text, 10 s). 100 MB measured
/// 2026-12-26 in the sandbox: a 99 MB PDF in 0.6 s and 318 MB of memory (limit: 1 GiB).
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Larger files are not read at all.
    pub max_input: u64,
    /// The text stops there (marked truncated).
    pub max_text: usize,
    /// Total uncompressed bytes read from a zip (docx, odt...).
    pub max_unzipped: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_input: 100 * 1024 * 1024,
            max_text: 2 * 1024 * 1024,
            max_unzipped: 200 * 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Text,
    Html,
    Xml,
    Pdf,
    Docx,
    Xlsx,
    Pptx,
    /// OpenDocument (odt, ods, odp, and their templates).
    Odf,
    Rtf,
    Eml,
}

impl Format {
    pub fn name(self) -> &'static str {
        match self {
            Format::Text => "text",
            Format::Html => "html",
            Format::Xml => "xml",
            Format::Pdf => "pdf",
            Format::Docx => "docx",
            Format::Xlsx => "xlsx",
            Format::Pptx => "pptx",
            Format::Odf => "odf",
            Format::Rtf => "rtf",
            Format::Eml => "eml",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        [
            Format::Text,
            Format::Html,
            Format::Xml,
            Format::Pdf,
            Format::Docx,
            Format::Xlsx,
            Format::Pptx,
            Format::Odf,
            Format::Rtf,
            Format::Eml,
        ]
        .into_iter()
        .find(|f| f.name() == s)
    }
}

/// Extensions read as plain text (code, data, notes).
const TEXT_EXT: &[&str] = &[
    "txt",
    "text",
    "md",
    "markdown",
    "mdown",
    "rst",
    "adoc",
    "org",
    "tex",
    "csv",
    "tsv",
    "log",
    "json",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "properties",
    "env",
    "sql",
    "graphql",
    "py",
    "js",
    "mjs",
    "cjs",
    "ts",
    "tsx",
    "jsx",
    "rs",
    "go",
    "java",
    "kt",
    "kts",
    "scala",
    "c",
    "h",
    "cc",
    "cpp",
    "hpp",
    "cs",
    "rb",
    "php",
    "pl",
    "lua",
    "r",
    "swift",
    "m",
    "sh",
    "bash",
    "zsh",
    "fish",
    "ps1",
    "bat",
    "cmd",
    "vue",
    "svelte",
    "css",
    "scss",
    "less",
    "dart",
    "ex",
    "exs",
    "erl",
    "hs",
    "ml",
    "clj",
    "el",
    "vim",
    "dockerfile",
    "makefile",
    "gradle",
    "srt",
    "vtt",
    "ics",
    "vcf",
    "bib",
    "patch",
    "diff",
];

/// Format of a file from its name, then its mime type; `None`: not read.
pub fn format_of(name: &str, mime: Option<&str>) -> Option<Format> {
    let lower = name.to_ascii_lowercase();
    let ext = lower.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    let by_ext = match ext {
        "pdf" => Some(Format::Pdf),
        "docx" | "docm" | "dotx" => Some(Format::Docx),
        "xlsx" | "xlsm" | "xltx" => Some(Format::Xlsx),
        "pptx" | "pptm" | "potx" => Some(Format::Pptx),
        "odt" | "ods" | "odp" | "ott" | "ots" | "otp" | "odg" => Some(Format::Odf),
        "rtf" => Some(Format::Rtf),
        "eml" => Some(Format::Eml),
        "html" | "htm" | "xhtml" => Some(Format::Html),
        "xml" | "svg" | "plist" | "xsd" | "xsl" => Some(Format::Xml),
        e if TEXT_EXT.contains(&e) => Some(Format::Text),
        _ if matches!(
            lower.as_str(),
            "readme" | "license" | "makefile" | "dockerfile"
        ) =>
        {
            Some(Format::Text)
        }
        _ => None,
    };
    if by_ext.is_some() {
        return by_ext;
    }
    match mime.unwrap_or("") {
        "application/pdf" => Some(Format::Pdf),
        "text/html" => Some(Format::Html),
        "message/rfc822" => Some(Format::Eml),
        "application/rtf" | "text/rtf" => Some(Format::Rtf),
        "application/json" | "application/x-sh" => Some(Format::Text),
        m if m.starts_with("text/") => Some(Format::Text),
        _ => None,
    }
}

/// Text being built, bounded.
pub struct TextOut {
    pub text: String,
    max: usize,
    pub truncated: bool,
}

impl TextOut {
    pub fn new(max: usize) -> Self {
        Self {
            text: String::new(),
            max,
            truncated: false,
        }
    }
    /// Appends `s` (cut at a char boundary at the limit); `false` once full.
    pub fn push(&mut self, s: &str) -> bool {
        if self.truncated {
            return false;
        }
        let room = self.max.saturating_sub(self.text.len());
        if s.len() <= room {
            self.text.push_str(s);
            return true;
        }
        let mut cut = room;
        while !s.is_char_boundary(cut) {
            cut -= 1;
        }
        self.text.push_str(&s[..cut]);
        self.truncated = true;
        false
    }
    pub fn full(&self) -> bool {
        self.truncated
    }
    /// A paragraph break, unless the text already ends with one.
    pub fn newline(&mut self) {
        if !self.text.is_empty() && !self.text.ends_with('\n') {
            self.push("\n");
        }
    }
    pub fn space(&mut self) {
        if !self.text.is_empty() && !self.text.ends_with(char::is_whitespace) {
            self.push(" ");
        }
    }
}

/// Result of an extraction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Extracted {
    pub text: String,
    pub truncated: bool,
}

/// Reads at most `max` bytes of `path` (`Err` if the file is larger).
pub fn read_bounded(path: &std::path::Path, max: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let f = open_read(path).map_err(|e| format!("open: {e}"))?;
    if !f.metadata().map_err(|e| format!("stat: {e}"))?.is_file() {
        return Err("not a regular file".into());
    }
    let mut buf = Vec::new();
    f.take(max + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("read: {e}"))?;
    if buf.len() as u64 > max {
        return Err(format!("larger than {max} bytes"));
    }
    Ok(buf)
}

/// Opens a file to read its content. Never blocks (Unix: a named pipe or a terminal is opened
/// non-blocking, refused by the callers since it is not a regular file) and never downloads
/// (Windows: a placeholder of a sync root is not hydrated, its read fails instead).
pub(crate) fn open_read(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_NO_RECALL: u32 = 0x0010_0000;
        o.custom_flags(FILE_FLAG_OPEN_NO_RECALL);
    }
    o.open(path)
}

/// Text of the file at `path`, in `format` (in-process: used for plain text only, the other
/// formats go through [`crate::sandbox`]).
pub fn extract(path: &std::path::Path, format: Format, l: &Limits) -> Result<Extracted, String> {
    extract_bytes(&read_bounded(path, l.max_input)?, format, l)
}

/// Text of the content `bytes`, in `format`. Opens no file: the sandboxed child calls it on
/// what it read from its standard input.
pub fn extract_bytes(bytes: &[u8], format: Format, l: &Limits) -> Result<Extracted, String> {
    if bytes.len() as u64 > l.max_input {
        return Err(format!("larger than {} bytes", l.max_input));
    }
    let mut out = TextOut::new(l.max_text);
    match format {
        Format::Text => text::extract(bytes, &mut out),
        Format::Html => html::extract(&text::decode(bytes), &mut out, true),
        Format::Xml => html::extract(&text::decode(bytes), &mut out, false),
        Format::Pdf => other::pdf(bytes, &mut out)?,
        Format::Docx | Format::Xlsx | Format::Pptx | Format::Odf => {
            office::extract(bytes, format, l, &mut out)?
        }
        Format::Rtf => other::rtf(bytes, &mut out),
        Format::Eml => other::eml(bytes, &mut out)?,
    }
    Ok(Extracted {
        text: out.text,
        truncated: out.truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_by_name_then_mime() {
        assert_eq!(format_of("Rapport.PDF", None), Some(Format::Pdf));
        assert_eq!(format_of("budget.ods", None), Some(Format::Odf));
        assert_eq!(format_of("main.rs", None), Some(Format::Text));
        assert_eq!(format_of("photo.jpg", Some("image/jpeg")), None);
        assert_eq!(
            format_of("sans-extension", Some("text/plain")),
            Some(Format::Text)
        );
        assert_eq!(format_of("x.bin", Some("application/octet-stream")), None);
        assert_eq!(Format::parse("docx"), Some(Format::Docx));
    }

    #[test]
    fn text_out_is_bounded_at_a_char_boundary() {
        let mut o = TextOut::new(5);
        assert!(o.push("ab"));
        assert!(!o.push("cdé€"));
        assert_eq!(o.text, "abcd"); // "é" would cross the limit
        assert!(o.full());
    }
}
