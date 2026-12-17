//! Wire types of the Twake files API (`io.cozy.files` documents, changes feed).

use serde::{Deserialize, Deserializer, Serialize};

/// One page of `GET /files/_changes`.
#[derive(Debug, Deserialize)]
pub struct ChangesPage {
    #[serde(deserialize_with = "string_or_number")]
    pub last_seq: String,
    /// Number of changes left after this page (0 = caught up).
    #[serde(default)]
    pub pending: u64,
    #[serde(default)]
    pub results: Vec<Change>,
}

/// One row of the changes feed (serializable: a change held back by an edit lock is stored
/// as JSON until it is applied, `Store::release_held`).
#[derive(Debug, Deserialize, Serialize)]
pub struct Change {
    pub id: String,
    #[serde(deserialize_with = "string_or_number")]
    pub seq: String,
    #[serde(default)]
    pub deleted: bool,
    pub doc: Option<FileDoc>,
    /// Revisions of the change (`[{"rev": …}]`): the doc rev when `fields` leaves `_rev` out.
    #[serde(default)]
    pub changes: Vec<ChangeRev>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ChangeRev {
    pub rev: String,
}

impl ChangesPage {
    /// With `fields`, docs come without `_id`/`_rev`: take them from the change row.
    pub fn fill_ids(&mut self) {
        for c in &mut self.results {
            if let Some(d) = c.doc.as_mut() {
                if d.id.is_empty() {
                    d.id = c.id.clone();
                }
                if d.rev.is_empty()
                    && let Some(r) = c.changes.first()
                {
                    d.rev = r.rev.clone();
                }
            }
        }
    }
}

impl Change {
    /// True for a deletion (hard delete on the server, or antivirus "deleted" entry).
    pub fn is_deleted(&self) -> bool {
        self.deleted || self.doc.as_ref().is_some_and(|d| d.deleted)
    }
}

/// An `io.cozy.files` document (file or directory), as sent with `include_docs=true`.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FileDoc {
    #[serde(rename = "_id", default)]
    pub id: String,
    #[serde(rename = "_rev", default)]
    pub rev: String,
    #[serde(rename = "_deleted", default)]
    pub deleted: bool,
    /// "file" or "directory".
    #[serde(rename = "type", default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub dir_id: Option<String>,
    /// The stack sends sizes as strings ("44"); accept numbers too.
    #[serde(default, deserialize_with = "opt_u64_lenient")]
    pub size: Option<u64>,
    #[serde(default)]
    pub md5sum: Option<String>,
    #[serde(default)]
    pub mime: Option<String>,
    #[serde(default)]
    pub trashed: bool,
    #[serde(default)]
    pub executable: bool,
    #[serde(default)]
    pub updated_at: Option<String>,
    /// Directories always have it; files only with `include_file_path=true`.
    #[serde(default)]
    pub path: Option<String>,
    /// Only `cozyMetadata.favorite` is requested (changes feed `fields`): the Drive window
    /// offline answers the favourites view from it (lot 8).
    #[serde(
        rename = "cozyMetadata",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub cozy_metadata: Option<CozyMetadata>,
    /// References to other documents (sharings, applications, albums…): the Drive window
    /// offline answers the sharings view and `referenced_by` queries from it (lot 8).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub referenced_by: Option<Vec<DocRef>>,
}

/// The part of `cozyMetadata` kept by the client.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct CozyMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favorite: Option<bool>,
}

/// A reference of `referenced_by` (`{"type": "io.cozy.sharings", "id": "…"}`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct DocRef {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
}

impl FileDoc {
    pub fn is_dir(&self) -> bool {
        self.kind.as_deref() == Some("directory")
    }
    /// Marked as a favourite in Twake Drive.
    pub fn is_favorite(&self) -> bool {
        self.cozy_metadata
            .as_ref()
            .and_then(|m| m.favorite)
            .unwrap_or(false)
    }
    /// In the trash: trashed file, the trash dir itself, or a directory below it.
    pub fn is_in_trash(&self) -> bool {
        self.trashed
            || self.id == crate::TRASH_DIR_ID
            || self
                .path
                .as_deref()
                .is_some_and(|p| p == "/.cozy_trash" || p.starts_with("/.cozy_trash/"))
    }
}

/// Response of `POST /files/:dir-id` and `PUT /files/:id` (JSON:API).
#[derive(Debug, Deserialize)]
pub struct JsonApiFile {
    pub data: JsonApiFileData,
}

#[derive(Debug, Deserialize)]
pub struct JsonApiFileData {
    pub id: String,
    pub meta: Option<JsonApiMeta>,
    pub attributes: serde_json::Value,
}

#[derive(Debug, Deserialize)]
pub struct JsonApiMeta {
    pub rev: Option<String>,
}

impl JsonApiFile {
    /// Converts the JSON:API answer into the same shape as a changes-feed doc.
    pub fn into_doc(self) -> crate::Result<FileDoc> {
        let mut attrs = self.data.attributes;
        let obj = attrs
            .as_object_mut()
            .ok_or_else(|| crate::Error::Other("attributes is not an object".into()))?;
        obj.insert("_id".into(), self.data.id.into());
        if let Some(rev) = self.data.meta.and_then(|m| m.rev) {
            obj.insert("_rev".into(), rev.into());
        }
        Ok(serde_json::from_value(attrs)?)
    }
}

/// Best-effort author of the current content of a file, from its `cozyMetadata` (the
/// server does not record a person for every upload): the OAuth client name of the device
/// that uploaded it, else the application (`uploadedBy.slug`), else the instance it was
/// uploaded on when it is not ours (`members` maps instance URLs to public names).
pub fn author_of(
    attributes: &serde_json::Value,
    me: &str,
    members: &[(String, String)],
) -> Option<String> {
    let m = &attributes["cozyMetadata"];
    let by = &m["uploadedBy"];
    if let Some(name) = by["oauthClient"]["name"].as_str().filter(|s| !s.is_empty()) {
        return Some(name.to_owned());
    }
    if let Some(slug) = by["slug"].as_str().filter(|s| !s.is_empty()) {
        return Some(
            match slug {
                "drive" => "Twake Drive",
                "onlyoffice" => "OnlyOffice",
                "notes" => "Twake Notes",
                "desktop" => "Twake Desktop",
                other => other,
            }
            .to_owned(),
        );
    }
    let on = m["uploadedOn"].as_str()?.trim_end_matches('/');
    if on == me.trim_end_matches('/') {
        return None;
    }
    members
        .iter()
        .find(|(i, _)| i.trim_end_matches('/') == on)
        .map(|(_, n)| n.clone())
        .or_else(|| on.split("//").nth(1).map(str::to_owned))
}

fn string_or_number<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    match serde_json::Value::deserialize(d)? {
        serde_json::Value::String(s) => Ok(s),
        serde_json::Value::Number(n) => Ok(n.to_string()),
        other => Err(serde::de::Error::custom(format!(
            "expected string or number, got {other}"
        ))),
    }
}

fn opt_u64_lenient<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    match Option::<serde_json::Value>::deserialize(d)? {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::Number(n)) => Ok(n.as_u64()),
        Some(serde_json::Value::String(s)) => s.parse().map(Some).map_err(serde::de::Error::custom),
        Some(other) => Err(serde::de::Error::custom(format!("bad size {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn author_from_metadata() {
        let me = "https://claire.example";
        let a = serde_json::json!({"cozyMetadata": {"uploadedBy": {"slug": "drive"}}});
        assert_eq!(author_of(&a, me, &[]).as_deref(), Some("Twake Drive"));
        let a = serde_json::json!({"cozyMetadata": {"uploadedBy": {"slug": "x",
            "oauthClient": {"name": "Twake Desktop NG (pc-bob)"}}}});
        assert_eq!(
            author_of(&a, me, &[]).as_deref(),
            Some("Twake Desktop NG (pc-bob)")
        );
        let a = serde_json::json!({"cozyMetadata": {"uploadedOn": "https://alice.example/"}});
        let members = vec![("https://alice.example".to_owned(), "Alice".to_owned())];
        assert_eq!(author_of(&a, me, &members).as_deref(), Some("Alice"));
        let a = serde_json::json!({"cozyMetadata": {"uploadedOn": "https://claire.example/"}});
        assert_eq!(author_of(&a, me, &members), None);
    }

    #[test]
    fn parses_changes_page() {
        let json = r#"{
          "last_seq": "17-abc", "pending": 2,
          "results": [
            {"id": "f1", "seq": "12-x", "doc": {"_id": "f1", "_rev": "1-a", "type": "file",
              "name": "a.txt", "dir_id": "io.cozy.files.root-dir", "size": "44",
              "md5sum": "m10UJxyUl3vzl6aYITZaeA==", "trashed": false, "path": "/a.txt"},
             "changes": [{"rev": "1-a"}]},
            {"id": "d1", "seq": 13, "doc": {"_id": "d1", "_rev": "2-b", "type": "directory",
              "name": "D", "dir_id": "io.cozy.files.trash-dir", "path": "/.cozy_trash/D"}},
            {"id": "x", "seq": "14-z", "deleted": true, "doc": {"_id": "x", "_rev": "3-c", "_deleted": true}}
          ]}"#;
        let p: ChangesPage = serde_json::from_str(json).unwrap();
        assert_eq!(p.last_seq, "17-abc");
        assert_eq!(p.pending, 2);
        assert_eq!(p.results.len(), 3);
        let f = p.results[0].doc.as_ref().unwrap();
        assert_eq!(f.size, Some(44));
        assert!(!f.is_dir() && !f.is_in_trash());
        assert_eq!(p.results[1].seq, "13");
        assert!(p.results[1].doc.as_ref().unwrap().is_in_trash());
        assert!(p.results[2].is_deleted());
    }
}
