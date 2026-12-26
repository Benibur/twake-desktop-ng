//! Shared drives on Windows (ADR 019, 021, 027; same rules as `twake-sync`):
//! - drives that cannot be read right now ([`DrivesDown`], H4 / P34: the other feeds go on,
//!   the drive is named in the status);
//! - shortcuts (`.lnk`) in « Drives partagés » to the drives shown inside another drive or a
//!   shared folder (P50, ADR 027): created by the service, never synchronized, recreated if
//!   they disappear ([`create_shortcut`], `Engine::place_links`).

use anyhow::{Context, Result};
use std::collections::BTreeMap;
use std::path::Path;
use twake_core::store::{Share, Store};
use windows::core::HSTRING;

/// A shared drive that cannot be read right now.
#[derive(Debug, Clone)]
pub struct DriveDown {
    pub sharing_id: String,
    pub name: String,
    /// HTTP status (502 when the owner's server is down, 403/404 when refused while still
    /// listed), 0 for another error.
    pub status: u16,
    pub since: f64,
    pub error: String,
    failures: u32,
}

impl DriveDown {
    pub fn json(&self) -> serde_json::Value {
        serde_json::json!({"sharing_id": self.sharing_id, "name": self.name,
            "status": self.status, "since": self.since, "error": self.error})
    }
}

/// The drives that cannot be read, by sharing id.
#[derive(Default)]
pub struct DrivesDown(BTreeMap<String, DriveDown>);

impl DrivesDown {
    /// `share` could not be read: recorded (activity `drive_unavailable` the first time).
    /// Returns the delay (seconds) before trying it again.
    pub fn down(&mut self, store: &Store, share: &Share, e: &twake_core::Error) -> f64 {
        let status = match e {
            twake_core::Error::Unavailable { status, .. } => *status,
            twake_core::Error::Http { status, .. } => *status,
            twake_core::Error::NotFound(_) => 404,
            _ => 0,
        };
        let entry = self
            .0
            .entry(share.sharing_id.clone())
            .or_insert_with(|| DriveDown {
                sharing_id: share.sharing_id.clone(),
                name: share.name.clone(),
                status,
                since: twake_core::util::now_s(),
                error: String::new(),
                failures: 0,
            });
        if entry.failures == 0 {
            tracing::warn!(drive = %share.name, "shared drive cannot be read ({e}): the rest goes on");
            store
                .log_activity(
                    "drive_unavailable",
                    serde_json::json!({"drive": share.name, "sharing_id": share.sharing_id,
                        "status": status, "error": e.to_string(),
                        "reason": "this shared drive cannot be read: the rest goes on"}),
                )
                .ok();
        }
        entry.status = status;
        entry.error = e.to_string();
        let delay = twake_core::ops::retry_delay(entry.failures as i64, e.retry_after());
        entry.failures = entry.failures.saturating_add(1);
        delay
    }

    /// The feed of drive `sid` was read: back to normal (activity `drive_available`).
    pub fn up(&mut self, store: &Store, sid: &str) {
        if let Some(d) = self.0.remove(sid) {
            tracing::info!(drive = %d.name, "shared drive readable again");
            store
                .log_activity(
                    "drive_available",
                    serde_json::json!({"drive": d.name, "sharing_id": d.sharing_id}),
                )
                .ok();
        }
    }

    /// The drives still down (retired drives are forgotten).
    pub fn current(&mut self, store: &Store) -> Vec<DriveDown> {
        let ids: std::collections::HashSet<String> = store
            .shares()
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.sharing_id)
            .collect();
        self.0.retain(|k, _| ids.contains(k));
        self.0.values().cloned().collect()
    }
}

/// Writes the shortcut `lnk` to folder `target` (IShellLink + IPersistFile).
pub fn create_shortcut(lnk: &Path, target: &Path, description: &str) -> Result<()> {
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, IPersistFile,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
    use windows_core::Interface;
    // SAFETY: COM calls on interfaces we own; strings outlive the calls.
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let sl: IShellLinkW =
            CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).context("ShellLink")?;
        sl.SetPath(&HSTRING::from(target.as_os_str()))
            .context("IShellLink::SetPath")?;
        sl.SetDescription(&HSTRING::from(description))
            .context("IShellLink::SetDescription")?;
        let pf: IPersistFile = sl.cast()?;
        pf.Save(&HSTRING::from(lnk.as_os_str()), true)
            .with_context(|| format!("IPersistFile::Save {}", lnk.display()))?;
    }
    Ok(())
}

/// File name of the shortcut of a link named `name` in « Drives partagés ».
pub fn shortcut_name(name: &str) -> String {
    format!("{name}.lnk")
}
