//! What the contents kept on this computer take: the sizes and the counts of `status`.

use serde_json::{Map, Value, json};
use std::time::Instant;
use twake_core::store::Store;

/// Counting goes through everything pinned (0.2 s for 100,000 files). A connection that follows the events keeps the last
/// figures: they are counted again only once the database has changed, and for a tenth of the time at most.
#[derive(Default)]
pub struct Kept {
    /// Version of the database counted, and when it may be counted again.
    counted: Option<(i64, Instant)>,
    figures: Map<String, Value>,
}

impl Kept {
    pub fn figures(&mut self, store: &Store) -> Map<String, Value> {
        let version = store.data_version().unwrap_or(0);
        let start = Instant::now();
        if self.is_due(version, start) {
            let (cache_bytes, cache_files) = store.cache_usage().unwrap_or((0, 0));
            let (pinned_roots, pinned_files, pinned_total_bytes) =
                store.pinned_counts().unwrap_or_default();
            self.figures = Map::from_iter(
                [
                    ("cache_bytes", cache_bytes),
                    ("cache_files", cache_files),
                    ("pinned_bytes", store.pinned_bytes().unwrap_or(0)),
                    ("pinned_files", pinned_files),
                    ("pinned_roots", pinned_roots),
                    ("pinned_total_bytes", pinned_total_bytes),
                ]
                .map(|(k, v)| (k.to_owned(), json!(v))),
            );
            self.counted = Some((version, start + start.elapsed() * 10));
        }
        self.figures.clone()
    }

    fn is_due(&self, version: i64, now: Instant) -> bool {
        self.counted
            .is_none_or(|(counted, next)| version != counted && now >= next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use twake_core::store::CacheEntry;

    #[test]
    fn counts_again_only_once_the_database_has_changed() {
        let dir = std::env::temp_dir().join(format!("twake-kept-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (reader, writer) = (
            Store::open(&dir.join("twake.db")).unwrap(),
            Store::open(&dir.join("twake.db")).unwrap(),
        );
        let mut kept = Kept::default();
        assert_eq!(kept.figures(&reader)["cache_bytes"], 0);

        // Nothing has changed: the last figures, without counting.
        kept.figures["cache_bytes"] = json!(7);
        kept.counted.as_mut().unwrap().1 = Instant::now();
        assert_eq!(kept.figures(&reader)["cache_bytes"], 7);

        writer
            .cache_put(&CacheEntry {
                id: "f1".into(),
                rev: "1-a".into(),
                md5: "x".into(),
                size: 12,
                path: "/gone".into(),
            })
            .unwrap();
        assert_eq!(kept.figures(&reader)["cache_bytes"], 12);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn counts_for_a_tenth_of_the_time_at_most() {
        let now = Instant::now();
        let kept = Kept {
            counted: Some((1, now + Duration::from_secs(9))), // counting has just taken 1 s
            ..Kept::default()
        };
        assert!(!kept.is_due(2, now + Duration::from_secs(8)));
        assert!(kept.is_due(2, now + Duration::from_secs(9)));
        assert!(!kept.is_due(1, now + Duration::from_secs(9)));
    }
}
