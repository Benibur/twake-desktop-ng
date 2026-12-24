//! Kernel cache invalidation (FUSE notifications, ADR 022), so that other applications see changes
//! made outside the kernel (server changes, planner decisions, API actions) at once instead
//! of after the attribute/entry validity ([`crate::fs::TTL`]).
//!
//! The mount remembers which (parent inode, name) the kernel holds for each inode it was
//! given (`lookup`, `create`, `mkdir`, kernel renames), with the lookup count, dropped on
//! `forget`. After each engine cycle, every node written since the last pass (`local_seq`
//! watermark: indexed) and every row deleted by the changes feed is invalidated:
//! - its old entry when its visible (parent, name) changed or it disappeared
//!   (`inval_entry`), so the old name stops resolving;
//! - the new (parent, name), in case a negative entry was cached;
//! - its inode (`inval_inode`: attributes and page cache), and the inodes of its old and new
//!   parent directories (size, mtime, listing).
//!
//! Only inodes the kernel knows are concerned: an initial sync of 100 000 items costs a
//! hash lookup per item, no syscall.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use twake_core::store::{Node, Store};
use twake_service::vfs::Vfs;

#[derive(Default)]
pub struct KernelCache {
    notifier: Mutex<Option<fuser::Notifier>>,
    /// ino -> (parent ino, name as the kernel knows it, lookup count).
    names: Mutex<HashMap<u64, (u64, String, u64)>>,
    /// `local_seq` already processed.
    watermark: AtomicU64,
    /// Off with `--no-kernel-inval` (measurements).
    pub disabled: AtomicBool,
    /// Notifications sent (status figure, tests).
    pub sent: AtomicU64,
    /// Links of « Drives partagés » (name, target) at the last pass (P50).
    links: Mutex<Vec<(String, String)>>,
}

impl Vfs for KernelCache {
    fn changed(&self, store: &Store, gone: &[u64]) {
        self.invalidate(store, gone);
    }

    fn figures(&self) -> serde_json::Map<String, serde_json::Value> {
        let figures = serde_json::json!({
            "known_inodes": self.known(),
            "notifications": self.sent.load(Ordering::Relaxed),
        });
        serde_json::Map::from_iter([("kernel_cache".to_owned(), figures)])
    }
}

impl KernelCache {
    pub fn set_notifier(&self, n: fuser::Notifier) {
        *self.notifier.lock().unwrap() = Some(n);
    }

    /// Drops the kernel's attributes of `ino` (size, times), not its pages: safe from within a
    /// request on that inode (a read in progress). The kernel asks again (getattr) when a read
    /// goes past the end it knew (BUG-FUZZ-2: a file grown on the server).
    pub fn invalidate_attrs(&self, ino: u64) {
        if self.disabled.load(Ordering::Relaxed) {
            return;
        }
        if let Some(n) = self.notifier.lock().unwrap().as_ref()
            && let Err(e) = n.inval_inode(fuser::INodeNo(ino), -1, 0)
        {
            tracing::debug!(ino, "inval_inode (attributes): {e}");
        }
    }

    pub fn set_watermark(&self, seq: i64) {
        self.watermark.store(seq.max(0) as u64, Ordering::Relaxed);
    }

    /// The kernel got an entry for `ino` (lookup, create, mkdir).
    pub fn remember(&self, ino: u64, parent: u64, name: &str) {
        let mut m = self.names.lock().unwrap();
        let e = m.entry(ino).or_insert((parent, String::new(), 0));
        e.0 = parent;
        e.1 = name.to_owned();
        e.2 += 1;
    }

    /// Kernel rename: same inode, new entry (the lookup count is unchanged).
    pub fn renamed(&self, ino: u64, parent: u64, name: &str) {
        if let Some(e) = self.names.lock().unwrap().get_mut(&ino) {
            e.0 = parent;
            e.1 = name.to_owned();
        }
    }

    pub fn forget(&self, ino: u64, nlookup: u64) {
        let mut m = self.names.lock().unwrap();
        if let Some(e) = m.get_mut(&ino) {
            e.2 = e.2.saturating_sub(nlookup);
            if e.2 == 0 {
                m.remove(&ino);
            }
        }
    }

    pub fn known(&self) -> usize {
        self.names.lock().unwrap().len()
    }

    /// Invalidates what changed in the store since the last pass (see module doc).
    /// `gone`: inodes of rows deleted meanwhile. Returns the number of notifications.
    pub fn invalidate(&self, store: &Store, gone: &[u64]) -> u64 {
        let notifier = match self.notifier.lock().unwrap().clone() {
            Some(n) => n,
            None => return 0,
        };
        let from = self.watermark.load(Ordering::Relaxed) as i64;
        let to = store.local_seq().unwrap_or(from);
        if to <= from && gone.is_empty() {
            return 0;
        }
        self.watermark.store(to.max(from) as u64, Ordering::Relaxed);
        if self.disabled.load(Ordering::Relaxed) {
            return 0;
        }
        // Snapshot of the entries to drop, outside the lock while notifying (a notification
        // may wait for a FUSE request that itself updates the map).
        let mut entries: Vec<(u64, String)> = Vec::new();
        let mut inodes: Vec<u64> = Vec::new();
        let mut fresh: Vec<(u64, String)> = Vec::new();
        {
            let mut names = self.names.lock().unwrap();
            for ino in gone {
                if let Some((p, n, _)) = names.remove(ino) {
                    entries.push((p, n));
                    inodes.push(p);
                }
            }
            // Big batches (initial pull of a drive, resync): walk the inodes the kernel
            // knows instead of every changed row.
            let changed: Vec<Node> = if to <= from {
                Vec::new()
            } else if (to - from) as usize > 4 * names.len() + 1000 {
                let known: Vec<u64> = names.keys().copied().collect();
                let mut v = Vec::new();
                for ino in known {
                    match store.node_by_ino(ino) {
                        Ok(Some(n)) if n.local_seq > from => v.push(n),
                        Ok(None) => {
                            if let Some((p, n, _)) = names.remove(&ino) {
                                entries.push((p, n));
                                inodes.push(p);
                            }
                        }
                        _ => {}
                    }
                }
                v
            } else {
                store.changed_since(from).unwrap_or_default()
            };
            for node in changed {
                let Some((kp, kname, _)) = names.get(&node.ino).cloned() else {
                    // Unknown to the kernel: only a negative entry may need dropping.
                    if let Some(p) = self.parent_ino(store, &node)
                        && (p == 1 || names.contains_key(&p))
                    {
                        fresh.push((p, twake_core::names::local_name(&node.name).into_owned()));
                    }
                    continue;
                };
                inodes.push(node.ino);
                let visible = !node.trashed;
                let new_parent = self.parent_ino(store, &node);
                let new_name = twake_core::names::local_name(&node.name).into_owned();
                if !visible || new_parent != Some(kp) || new_name != kname {
                    entries.push((kp, kname.clone()));
                    inodes.push(kp);
                    if visible && let Some(np) = new_parent {
                        fresh.push((np, new_name));
                        inodes.push(np);
                    }
                    names.remove(&node.ino);
                }
            }
        }
        // Links of « Drives partagés » (P50): not rows, compared with what was there.
        if let Ok(links) = store.drive_links() {
            let now: Vec<(String, String)> =
                links.into_iter().map(|l| (l.name, l.target_id)).collect();
            let mut was = self.links.lock().unwrap();
            if *was != now
                && let Ok(Some(dir)) = store.node_by_id(twake_core::SHARED_DRIVES_DIR_ID)
            {
                for (name, _) in was.iter().chain(now.iter()) {
                    entries.push((dir.ino, name.clone()));
                }
                inodes.push(dir.ino);
            }
            *was = now;
        }
        let mut sent = 0u64;
        for (p, n) in entries.iter().chain(fresh.iter()) {
            if let Err(e) = notifier.inval_entry(fuser::INodeNo(*p), OsStr::new(n)) {
                tracing::debug!(parent = p, name = %n, "inval_entry: {e}");
            }
            sent += 1;
        }
        inodes.sort_unstable();
        inodes.dedup();
        for ino in inodes {
            if let Err(e) = notifier.inval_inode(fuser::INodeNo(ino), 0, 0) {
                tracing::debug!(ino, "inval_inode: {e}");
            }
            sent += 1;
        }
        if sent > 0 {
            tracing::debug!(sent, "kernel cache invalidated");
        }
        self.sent.fetch_add(sent, Ordering::Relaxed);
        sent
    }

    fn parent_ino(&self, store: &Store, node: &Node) -> Option<u64> {
        let pid = node.parent_id.as_deref()?;
        if pid == twake_core::ROOT_DIR_ID {
            return Some(1);
        }
        store.node_by_id(pid).ok().flatten().map(|p| p.ino)
    }
}
