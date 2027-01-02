//! Names that stay on this Mac, and names in its trash.

/// Temporary and system files never sent to Twake: the list of the Windows service, and what only macOS writes.
pub fn ignored(name: &str) -> bool {
    let l = name.to_lowercase();
    l.starts_with("~$")
        || l.starts_with(".~lock.")
        || l.ends_with(".tmp")
        || l.ends_with('~')
        || l == "desktop.ini"
        || l == "thumbs.db"
        || l == ".ds_store"
        || l.starts_with("._")
        || l == ".localized"
        || l == ".temporaryitems"
        || l == ".fseventsd"
        || l == ".spotlight-v100"
        || l == ".trashes"
        || l == "icon\r"
}

/// `server`, name of an item in the Twake trash, without the nine digits the server adds when the name is already taken
/// there (« a.txt (123456789) »). It removes them too when it restores the item.
pub fn before_trash(server: &str) -> &str {
    match server.strip_suffix(')').and_then(|s| s.rsplit_once(" (")) {
        Some((name, n)) if n.len() == 9 && n.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => server,
    }
}

/// `server` as the Mac's trash shows it: the number before the extension, or the file would lose its type.
pub fn trash_name(server: &str, dir: bool) -> String {
    let name = before_trash(server);
    let number = &server[name.len()..];
    match name.rfind('.') {
        Some(dot) if dot > 0 && !dir => format!("{}{number}{}", &name[..dot], &name[dot..]),
        _ => server.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_files_stay_here() {
        for n in [
            ".DS_Store",
            "._photo.jpg",
            "~$rapport.docx",
            ".~lock.a.odt#",
            "~WRD0001.tmp",
            "a.txt~",
            "Icon\r",
        ] {
            assert!(ignored(n), "{n}");
        }
        for n in ["a.txt", ".gitignore", "Icon", "tmp", "~a", "été.pages"] {
            assert!(!ignored(n), "{n}");
        }
    }

    #[test]
    fn numbers_of_the_twake_trash() {
        for (server, dir, own, shown) in [
            ("a.txt", false, "a.txt", "a.txt"),
            ("a.txt (012345678)", false, "a.txt", "a (012345678).txt"),
            ("été.v2 (123456789)", true, "été.v2", "été.v2 (123456789)"),
            (".env (123456789)", false, ".env", ".env (123456789)"),
            ("a (2).txt", false, "a (2).txt", "a (2).txt"),
            ("a (2026)", false, "a (2026)", "a (2026)"),
            ("a (12345678x)", false, "a (12345678x)", "a (12345678x)"),
        ] {
            assert_eq!(before_trash(server), own);
            assert_eq!(trash_name(server, dir), shown);
        }
    }
}
