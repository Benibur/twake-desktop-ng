//! File names across operating systems (architecture § 4.7, ADR 020).
//!
//! The server name is the truth and is never rewritten behind the user's back. Policy:
//!
//! - **Unicode normalization**: names created or renamed on this device are sent in **NFC**
//!   (macOS peers may send NFD). Server names are shown as they are; a lookup that does not
//!   match exactly falls back to a canonically-equivalent match ([`same_nfc`]), so typing
//!   "Café" finds a "Cafe\u{301}" sent by a Mac.
//! - **Case**: Linux and the server are case-sensitive: "Rapport.txt" and "rapport.txt" are
//!   two files and both are shown on Linux. Creating such a pair locally is allowed, but
//!   reported ([`warnings`], activity `name_warning`) because Windows and macOS devices
//!   cannot show both under the same name.
//! - **Windows-only restrictions** (`: * ? " < > | \`, trailing dot or space, `CON`, `NUL`…)
//!   are fine on Linux: such names are shown and created as they are, with a `name_warning`
//!   for local creations ([`valid_windows_name`] is also what the Windows VFS uses).
//! - **Names Linux cannot hold** (server names containing `/` or NUL, `.`/`..`, empty, longer
//!   than 255 bytes): shown under a substitute name ([`local_name`]), mapped back to the
//!   item by identity; the server name is kept unless the user renames the item.

use unicode_normalization::{UnicodeNormalization, is_nfc};

/// Longest file name Linux accepts (bytes, `NAME_MAX`).
pub const NAME_MAX: usize = 255;

/// NFC form of `name` (no allocation when it already is NFC).
pub fn nfc(name: &str) -> std::borrow::Cow<'_, str> {
    if is_nfc(name) {
        std::borrow::Cow::Borrowed(name)
    } else {
        std::borrow::Cow::Owned(name.nfc().collect())
    }
}

/// True when `a` and `b` are canonically equivalent (same NFC form).
pub fn same_nfc(a: &str, b: &str) -> bool {
    a == b || nfc(a) == nfc(b)
}

/// Case- and normalization-insensitive key (what Windows/macOS consider "the same name").
pub fn fold_key(name: &str) -> String {
    nfc(name).to_lowercase()
}

/// Name of a server item as shown by the Linux mount. Identity for every valid name;
/// a substitute for the names Linux cannot hold:
/// `/` → `∕` (U+2215), NUL → `␀` (U+2400), `.` → `․` (U+2024), `..` → `‥` (U+2025),
/// empty → `_`, and names longer than 255 bytes are shortened, keeping the extension, with
/// a short hash of the full name (so two long siblings stay distinct).
pub fn local_name(server: &str) -> std::borrow::Cow<'_, str> {
    use std::borrow::Cow;
    let bad = server.is_empty()
        || server == "."
        || server == ".."
        || server.len() > NAME_MAX
        || server.contains(['/', '\0']);
    if !bad {
        return Cow::Borrowed(server);
    }
    let mut s = match server {
        "" => "_".to_owned(),
        "." => "\u{2024}".to_owned(),
        ".." => "\u{2025}".to_owned(),
        _ => server.replace('/', "\u{2215}").replace('\0', "\u{2400}"),
    };
    if s.len() > NAME_MAX {
        s = shorten(&s, server);
    }
    Cow::Owned(s)
}

/// True when the server name is shown under another name on Linux.
pub fn needs_substitute(server: &str) -> bool {
    matches!(local_name(server), std::borrow::Cow::Owned(_))
}

/// Name shown for the `n`th item of a folder whose names the system takes for the same: "a (2).txt", "Dossier 1.0 (2)" for
/// a folder.
pub fn numbered(server: &str, n: usize, dir: bool) -> String {
    let dot = server.rfind('.').filter(|&i| i > 0 && !dir);
    let (stem, ext) = server.split_at(dot.unwrap_or(server.len()));
    local_name(&format!("{stem} ({n}){ext}")).into_owned()
}

/// `stem~hash.ext` within [`NAME_MAX`] bytes, cut on a character boundary.
fn shorten(s: &str, full: &str) -> String {
    let hash = {
        use md5::Digest;
        let d = md5::Md5::digest(full.as_bytes());
        format!("{:02x}{:02x}{:02x}{:02x}", d[0], d[1], d[2], d[3])
    };
    let ext = match s.rfind('.') {
        Some(i) if i > 0 && s.len() - i <= 16 => &s[i..],
        _ => "",
    };
    let budget = NAME_MAX - ext.len() - 1 - hash.len();
    let stem = &s[..s.len() - ext.len()];
    let mut cut = budget.min(stem.len());
    while !stem.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}~{hash}{ext}", &stem[..cut])
}

/// Names Windows cannot hold (control characters, `< > : " / \ | ? *`, trailing dot or
/// space, reserved device names).
pub fn valid_windows_name(name: &str) -> bool {
    if name.is_empty() || name.ends_with(' ') || name.ends_with('.') {
        return false;
    }
    if name.chars().any(|c| {
        (c as u32) < 32 || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
    }) {
        return false;
    }
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"];
    !(reserved.contains(&stem.as_str())
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit()))
}

/// Cross-OS warnings for a name created or renamed on this device: `"windows"` (invalid on
/// Windows), `"case"` (a sibling differs only by case or normalization: one of them gets a
/// suffix on Windows and macOS).
pub fn warnings<'a>(name: &str, siblings: impl IntoIterator<Item = &'a str>) -> Vec<&'static str> {
    let mut w = Vec::new();
    if !valid_windows_name(name) {
        w.push("windows");
    }
    let key = fold_key(name);
    if siblings
        .into_iter()
        .any(|s| s != name && fold_key(s) == key)
    {
        w.push("case");
    }
    w
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nfc_and_equivalence() {
        let nfd = "Cafe\u{301}.txt";
        assert_eq!(nfc(nfd), "Café.txt");
        assert!(matches!(nfc("Café.txt"), std::borrow::Cow::Borrowed(_)));
        assert!(same_nfc(nfd, "Café.txt"));
        assert!(!same_nfc("Cafe.txt", "Café.txt"));
        assert_eq!(fold_key("RÉSUMÉ.TXT"), fold_key("re\u{301}sume\u{301}.txt"));
    }

    #[test]
    fn linux_substitutes() {
        assert_eq!(local_name("a.txt"), "a.txt");
        assert!(
            !needs_substitute("a:b?.txt"),
            "Windows-only issue: fine on Linux"
        );
        assert_eq!(local_name("a/b.txt"), "a\u{2215}b.txt");
        assert_eq!(local_name("nul\0x"), "nul\u{2400}x");
        assert_eq!(local_name("."), "\u{2024}");
        assert_eq!(local_name(".."), "\u{2025}");
        assert_eq!(local_name(""), "_");
        let long = format!("{}.pdf", "é".repeat(200)); // 404 bytes
        let a = local_name(&long);
        assert!(a.len() <= NAME_MAX && a.ends_with(".pdf"), "{a}");
        let long2 = format!("{}x.pdf", "é".repeat(200));
        assert_ne!(local_name(&long2), a, "distinct long names stay distinct");
        assert!(std::str::from_utf8(a.as_bytes()).is_ok());
    }

    #[test]
    fn numbers() {
        for (server, dir, shown) in [
            ("a.b.txt", false, "a.b (2).txt"),
            ("Dossier 1.0", true, "Dossier 1.0 (2)"),
            (".env", false, ".env (2)"),
            ("a/b", false, "a\u{2215}b (2)"),
        ] {
            assert_eq!(numbered(server, 2, dir), shown);
        }
        let long = numbered(&format!("{}.pdf", "x".repeat(250)), 2, false);
        assert!(long.len() <= NAME_MAX && long.ends_with(".pdf"), "{long}");
    }

    #[test]
    fn windows_and_case_warnings() {
        assert!(valid_windows_name("Rapport 2026.docx"));
        for bad in [
            "a:b",
            "x?",
            "trailing.",
            "trailing ",
            "CON",
            "nul.txt",
            "COM1.log",
            "a|b",
        ] {
            assert!(!valid_windows_name(bad), "{bad}");
        }
        assert!(valid_windows_name("COM10.txt") && valid_windows_name("Console.txt"));
        assert_eq!(warnings("ok.txt", ["other.txt"]), Vec::<&str>::new());
        assert_eq!(warnings("Rapport.txt", ["rapport.txt"]), vec!["case"]);
        assert_eq!(warnings("a:b", ["A:B"]), vec!["windows", "case"]);
        assert_eq!(warnings("x.txt", ["x.txt"]), Vec::<&str>::new(), "itself");
    }
}
