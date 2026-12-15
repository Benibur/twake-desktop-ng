//! OAuth account of the device, kept in the OS secret store.
//!
//! The UI (Electron) runs the OAuth wizard and writes the account here (through
//! `twake-sync account save`); the service reads it at start and writes the refreshed tokens
//! back. One schema for every platform (documented in `core/README.md`, « Compte et jetons »):
//!
//! - **Linux**: Secret Service (gnome-keyring, KWallet ≥ 5.97, KeePassXC…), default
//!   collection, one item with the attributes `application=twake-desktop-ng`,
//!   `kind=oauth-account`, `xdg:schema=org.twake.DesktopNG.Account` (plus `instance`, for
//!   humans), label « Twake Desktop NG — <instance> », secret = the JSON of [`Account`]
//!   (`text/plain`, UTF-8).
//! - **Windows**: Credential Manager, generic credential `twake-desktop-ng/account`
//!   (`UserName` = instance, blob = the same JSON in UTF-8, persisted for the user on this
//!   machine).
//! - **Tests and tools**: a JSON file (`--token-file`), same JSON; the output of
//!   `bin/stack token` (`instance`, `access_token`, no refresh token) is accepted too.

use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// `application` attribute of the Secret Service item.
pub const APPLICATION: &str = "twake-desktop-ng";
/// `kind` attribute of the Secret Service item.
pub const KIND: &str = "oauth-account";
/// `xdg:schema` attribute (libsecret schema name, shown by Seahorse).
pub const XDG_SCHEMA: &str = "org.twake.DesktopNG.Account";
/// Target name of the Windows generic credential.
pub const WINDOWS_TARGET: &str = "twake-desktop-ng/account";

/// The OAuth account of this device: Twake space + registered client + tokens.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Account {
    /// Schema version of this JSON (1).
    #[serde(default = "one")]
    pub version: u32,
    /// Twake space, e.g. `https://ben.twake.app` (no trailing slash).
    pub instance: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    /// Token of the dynamic client registration (to unregister the device).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registration_access_token: Option<String>,
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    /// Unix time (s) of the last write (wizard or refresh).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<f64>,
}

fn one() -> u32 {
    1
}

impl Account {
    pub fn from_json(json: &str) -> Result<Self> {
        let mut a: Account = serde_json::from_str(json)
            .map_err(|e| Error::Other(format!("account: invalid JSON ({e})")))?;
        if a.instance.is_empty() || a.access_token.is_empty() {
            return Err(Error::Other(
                "account: \"instance\" and \"access_token\" are required".into(),
            ));
        }
        a.instance = a.instance.trim_end_matches('/').to_owned();
        Ok(a)
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    /// Can the access token be renewed without the user (refresh_token grant)?
    pub fn can_refresh(&self) -> bool {
        self.refresh_token.is_some() && self.client_id.is_some() && self.client_secret.is_some()
    }

    /// Public view, without any secret (`twake-sync account show`).
    pub fn public_view(&self) -> serde_json::Value {
        serde_json::json!({
            "instance": self.instance,
            "client_id": self.client_id,
            "scope": self.scope,
            "can_refresh": self.can_refresh(),
            "updated_at": self.updated_at,
        })
    }
}

/// Where the account lives.
pub trait SecretStore: Send + Sync {
    /// The stored account, `None` when there is none.
    fn load(&self) -> Result<Option<Account>>;
    fn save(&self, account: &Account) -> Result<()>;
    /// Deletes the account; true if there was one.
    fn delete(&self) -> Result<bool>;
    /// Short name for logs and the UI (`secret-service`, `credential-manager`, `file:<path>`).
    fn describe(&self) -> String;
}

/// JSON file (tests, tools). Written atomically with mode 600.
pub struct FileStore {
    pub path: PathBuf,
}

impl FileStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }
}

impl SecretStore for FileStore {
    fn load(&self) -> Result<Option<Account>> {
        match std::fs::read_to_string(&self.path) {
            Ok(s) => Account::from_json(&s).map(Some),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    fn save(&self, account: &Account) -> Result<()> {
        let tmp = self.path.with_extension("tmp");
        write_private(&tmp, account.to_json().as_bytes())?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }

    fn delete(&self) -> Result<bool> {
        match std::fs::remove_file(&self.path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    fn describe(&self) -> String {
        format!("file:{}", self.path.display())
    }
}

#[cfg(unix)]
fn write_private(path: &Path, data: &[u8]) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(data)?;
    f.sync_all()?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private(path: &Path, data: &[u8]) -> Result<()> {
    std::fs::write(path, data)?;
    Ok(())
}

/// `account …` subcommand of the service binaries (`twake-sync`, `twake-vfs`): what the app runs
/// to write, read and delete the account (`app/src/main/account.ts`).
pub enum AccountAction {
    /// Store the account given as JSON (read from stdin by the caller).
    Save(String),
    /// Print the account: public view, or the full JSON with `secrets`.
    Show {
        secrets: bool,
    },
    Delete,
    /// Renew the access token now (refresh_token grant) and store it.
    Refresh,
}

/// Runs an [`AccountAction`] against `store`, prints its JSON result on stdout and returns the
/// process exit code (3: no account, for `show`).
pub fn account_command(
    store: std::sync::Arc<dyn SecretStore>,
    action: AccountAction,
) -> Result<i32> {
    match action {
        AccountAction::Save(json) => {
            let mut acc = Account::from_json(&json)?;
            acc.updated_at.get_or_insert_with(crate::util::now_s);
            store.save(&acc)?;
            println!(
                "{}",
                serde_json::json!({"saved": true, "store": store.describe(), "instance": acc.instance})
            );
        }
        AccountAction::Show { secrets } => match store.load()? {
            Some(a) if secrets => println!("{}", a.to_json()),
            Some(a) => {
                let mut v = a.public_view();
                v["store"] = serde_json::json!(store.describe());
                println!("{v}");
            }
            None => {
                println!(
                    "{}",
                    serde_json::json!({"account": null, "store": store.describe()})
                );
                return Ok(3);
            }
        },
        AccountAction::Delete => {
            let deleted = store.delete()?;
            println!(
                "{}",
                serde_json::json!({"deleted": deleted, "store": store.describe()})
            );
        }
        AccountAction::Refresh => {
            let acc = store
                .load()?
                .ok_or_else(|| Error::Other("no account".into()))?;
            let c = crate::api::Client::with_account(acc, store.clone())?;
            c.refresh_now()?;
            let a = store
                .load()?
                .ok_or_else(|| Error::Other("account vanished".into()))?;
            println!("{}", a.public_view());
        }
    }
    Ok(0)
}

/// The secret store of the OS (Secret Service on Linux, Credential Manager on Windows).
pub fn os_store() -> Result<Box<dyn SecretStore>> {
    #[cfg(target_os = "linux")]
    {
        Ok(Box::new(linux::SecretServiceStore))
    }
    #[cfg(windows)]
    {
        Ok(Box::new(windows_cred::CredentialManagerStore))
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        Err(Error::Other(
            "no OS secret store on this platform yet".into(),
        ))
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use secret_service::EncryptionType;
    use secret_service::blocking::SecretService;
    use std::collections::HashMap;

    pub struct SecretServiceStore;

    fn ss_err(e: secret_service::Error) -> Error {
        Error::Other(format!("secret service: {e}"))
    }

    fn query() -> HashMap<&'static str, &'static str> {
        HashMap::from([("application", APPLICATION), ("kind", KIND)])
    }

    fn connect() -> Result<SecretService<'static>> {
        SecretService::connect(EncryptionType::Dh).map_err(ss_err)
    }

    impl SecretStore for SecretServiceStore {
        fn load(&self) -> Result<Option<Account>> {
            let ss = connect()?;
            let found = ss.search_items(query()).map_err(ss_err)?;
            let item = match (found.unlocked.first(), found.locked.first()) {
                (Some(i), _) => i,
                (None, Some(i)) => {
                    // May show the keyring's unlock prompt in a desktop session.
                    i.unlock().map_err(ss_err)?;
                    i
                }
                (None, None) => return Ok(None),
            };
            let secret = item.get_secret().map_err(ss_err)?;
            let s = String::from_utf8(secret)
                .map_err(|_| Error::Other("secret service: account is not UTF-8".into()))?;
            Account::from_json(&s).map(Some)
        }

        fn save(&self, account: &Account) -> Result<()> {
            let ss = connect()?;
            // Never the "session" collection (in memory, lost at logout). Without a default
            // collection (no login keyring, e.g. automatic login), ask the keyring to create
            // one: gnome-keyring then shows its own "new keyring password" prompt.
            let coll = match ss.get_default_collection() {
                Ok(c) => c,
                Err(_) => ss
                    .create_collection("Connexion", "default")
                    .map_err(ss_err)?,
            };
            coll.ensure_unlocked().map_err(ss_err)?;
            let mut attrs = query();
            attrs.insert("xdg:schema", XDG_SCHEMA);
            attrs.insert("instance", account.instance.as_str());
            // Replace = same attributes; delete first any item of another instance.
            for it in ss.search_items(query()).map_err(ss_err)?.unlocked {
                let same = it
                    .get_attributes()
                    .ok()
                    .and_then(|a| a.get("instance").cloned())
                    .is_some_and(|i| i == account.instance);
                if !same {
                    it.delete().map_err(ss_err)?;
                }
            }
            coll.create_item(
                &format!("Twake Desktop NG — {}", account.instance),
                attrs,
                account.to_json().as_bytes(),
                true,
                "text/plain",
            )
            .map_err(ss_err)?;
            Ok(())
        }

        fn delete(&self) -> Result<bool> {
            let ss = connect()?;
            let found = ss.search_items(query()).map_err(ss_err)?;
            let mut any = false;
            for it in found.unlocked.iter().chain(found.locked.iter()) {
                it.delete().map_err(ss_err)?;
                any = true;
            }
            Ok(any)
        }

        fn describe(&self) -> String {
            "secret-service".into()
        }
    }
}

#[cfg(windows)]
mod windows_cred {
    use super::*;
    use windows::Win32::Foundation::{ERROR_NOT_FOUND, FILETIME};
    use windows::Win32::Security::Credentials::{
        CRED_FLAGS, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW,
        CredFree, CredReadW, CredWriteW,
    };
    use windows::core::{HSTRING, PWSTR};

    pub struct CredentialManagerStore;

    /// Maximum blob size of a generic credential (CRED_MAX_CREDENTIAL_BLOB_SIZE).
    const MAX_BLOB: usize = 5 * 512;

    fn not_found(e: &windows::core::Error) -> bool {
        e.code() == ERROR_NOT_FOUND.to_hresult()
    }

    impl SecretStore for CredentialManagerStore {
        fn load(&self) -> Result<Option<Account>> {
            let target = HSTRING::from(WINDOWS_TARGET);
            let mut p: *mut CREDENTIALW = std::ptr::null_mut();
            // SAFETY: valid target string and out pointer; freed with CredFree below.
            match unsafe { CredReadW(&target, CRED_TYPE_GENERIC, None, &mut p) } {
                Ok(()) => {}
                Err(e) if not_found(&e) => return Ok(None),
                Err(e) => return Err(Error::Other(format!("credential manager: {e}"))),
            }
            // SAFETY: CredReadW succeeded: p points to a CREDENTIALW whose blob holds
            // CredentialBlobSize bytes.
            let bytes = unsafe {
                let c = &*p;
                let b = std::slice::from_raw_parts(c.CredentialBlob, c.CredentialBlobSize as usize)
                    .to_vec();
                CredFree(p as *const _);
                b
            };
            let s = String::from_utf8(bytes)
                .map_err(|_| Error::Other("credential manager: account is not UTF-8".into()))?;
            Account::from_json(&s).map(Some)
        }

        fn save(&self, account: &Account) -> Result<()> {
            let mut blob = account.to_json().into_bytes();
            if blob.len() > MAX_BLOB {
                return Err(Error::Other(format!(
                    "credential manager: account too large ({} bytes > {MAX_BLOB})",
                    blob.len()
                )));
            }
            let mut target: Vec<u16> = WINDOWS_TARGET.encode_utf16().chain([0]).collect();
            let mut user: Vec<u16> = account.instance.encode_utf16().chain([0]).collect();
            let cred = CREDENTIALW {
                Flags: CRED_FLAGS(0),
                Type: CRED_TYPE_GENERIC,
                TargetName: PWSTR(target.as_mut_ptr()),
                Comment: PWSTR::null(),
                LastWritten: FILETIME::default(),
                CredentialBlobSize: blob.len() as u32,
                CredentialBlob: blob.as_mut_ptr(),
                Persist: CRED_PERSIST_LOCAL_MACHINE,
                AttributeCount: 0,
                Attributes: std::ptr::null_mut(),
                TargetAlias: PWSTR::null(),
                UserName: PWSTR(user.as_mut_ptr()),
            };
            // SAFETY: every pointer of `cred` outlives the call.
            unsafe { CredWriteW(&cred, 0) }
                .map_err(|e| Error::Other(format!("credential manager: {e}")))
        }

        fn delete(&self) -> Result<bool> {
            let target = HSTRING::from(WINDOWS_TARGET);
            // SAFETY: valid target string.
            match unsafe { CredDeleteW(&target, CRED_TYPE_GENERIC, None) } {
                Ok(()) => Ok(true),
                Err(e) if not_found(&e) => Ok(false),
                Err(e) => Err(Error::Other(format!("credential manager: {e}"))),
            }
        }

        fn describe(&self) -> String {
            "credential-manager".into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_token_file_is_accepted() {
        let a = Account::from_json(
            r#"{"instance": "https://a.example/", "client_id": "c", "access_token": "t"}"#,
        )
        .unwrap();
        assert_eq!(a.instance, "https://a.example");
        assert_eq!(a.version, 1);
        assert!(!a.can_refresh());
        assert!(Account::from_json(r#"{"instance": "x"}"#).is_err());
    }

    #[test]
    fn file_store_roundtrip_is_private() {
        let dir = std::env::temp_dir().join(format!("tdesk-secrets-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let st = FileStore::new(dir.join("tok.json"));
        assert!(st.load().unwrap().is_none());
        let a = Account {
            version: 1,
            instance: "https://a.example".into(),
            client_id: Some("c".into()),
            client_secret: Some("s".into()),
            access_token: "t".into(),
            refresh_token: Some("r".into()),
            ..Default::default()
        };
        st.save(&a).unwrap();
        assert_eq!(st.load().unwrap().unwrap(), a);
        assert!(a.can_refresh());
        assert!(!a.public_view().to_string().contains("\"t\""));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&st.path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert!(st.delete().unwrap());
        assert!(!st.delete().unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }
}
