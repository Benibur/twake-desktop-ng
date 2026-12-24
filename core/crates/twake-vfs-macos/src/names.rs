//! Names that stay on this Mac.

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

#[cfg(test)]
mod tests {
    use super::ignored;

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
}
