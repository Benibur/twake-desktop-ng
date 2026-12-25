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
//! - **macOS**: login keychain, one generic password per account: service
//!   `twake-desktop-ng/account`, account = [`account_id`], label « Twake Desktop NG — <id> »,
//!   secret = the same JSON. macOS only gives it to the program that made it, known by its
//!   signature (identifier and team, whatever the version).
//! - **Tests and tools**: a JSON file (`--token-file`), same JSON; the output of
//!   `bin/stack token` (`instance`, `access_token`, no refresh token) is accepted too.
//!
//! **Several accounts** (ADR 034): one item per account. [`os_store_for`] with an instance only
//! reads, writes and deletes the item of that account (Linux: its `instance` attribute; Windows:
//! the credential `twake-desktop-ng/account/<id>`, or the older `twake-desktop-ng/account` when it
//! holds that instance). Without an instance, the store refuses to choose when it holds several
//! accounts (macOS: always); saving never deletes the item of another account.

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
/// « Service » (« Emplacement ») of the items of the macOS keychain.
pub const KEYCHAIN_SERVICE: &str = "twake-desktop-ng/account";

/// Identifier of the account of `instance` on this computer (ADR 034): the host of the space in
/// lowercase, `:port` written `_port` (`https://Ben.Twake.app` → `ben.twake.app`). Used in unit,
/// folder and credential names; mirrored by `app/src/main/accounts.ts` (`accountIdOf`).
pub fn account_id(instance: &str) -> String {
    let rest = instance
        .split_once("://")
        .map(|(_, r)| r)
        .unwrap_or(instance);
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.rsplit_once('@').map(|(_, h)| h).unwrap_or(host);
    host.to_ascii_lowercase().replace(':', "_")
}

/// Same space? (scheme and trailing slash ignored, host case-insensitive).
pub fn same_instance(a: &str, b: &str) -> bool {
    account_id(a) == account_id(b)
}

#[cfg(target_os = "linux")]
const SEVERAL: &str = "several accounts in the secret store: pass --instance <address of the space> (or TWAKE_INSTANCE)";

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
    /// Short name for logs and the UI (`secret-service`, `credential-manager`, `keychain`, `file:<path>`).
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

/// The secret store of the OS (Secret Service on Linux, Credential Manager on Windows, Keychain on macOS), without
/// choosing an account: fine while there is one; refuses when there are several (ADR 034), and on macOS always.
pub fn os_store() -> Result<Box<dyn SecretStore>> {
    os_store_for(None)
}

/// The secret store of the OS limited to the account of `instance` (ADR 034); `None`: see
/// [`os_store`].
pub fn os_store_for(instance: Option<&str>) -> Result<Box<dyn SecretStore>> {
    let instance = instance.map(|i| i.trim_end_matches('/').to_owned());
    #[cfg(target_os = "linux")]
    {
        Ok(Box::new(linux::SecretServiceStore { instance }))
    }
    #[cfg(windows)]
    {
        Ok(Box::new(windows_cred::CredentialManagerStore { instance }))
    }
    #[cfg(target_os = "macos")]
    match instance {
        Some(instance) => Ok(Box::new(keychain::KeychainStore { instance })),
        None => Err(Error::Other(
            "keychain: pass --instance <address of the space>".into(),
        )),
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = instance;
        Err(Error::Other(
            "no OS secret store on this platform yet".into(),
        ))
    }
}

/// The secret store answers with an error rather than open a window: for a service nobody has just started. Only
/// macOS opens one for that, when its keychain is locked or when another program changed the item.
pub fn no_dialog() {
    #[cfg(target_os = "macos")]
    match security_framework::os::macos::keychain::SecKeychain::disable_user_interaction() {
        // Dropping it would allow the windows again.
        Ok(until_dropped) => std::mem::forget(until_dropped),
        Err(e) => tracing::warn!("keychain: {e}"),
    }
}

#[cfg(target_os = "macos")]
mod keychain {
    use super::*;
    use security_framework::base::Error as KeychainError;
    use security_framework::passwords::{
        PasswordOptions, delete_generic_password_options, generic_password,
        set_generic_password_options,
    };

    // SecBase.h
    const INVALID_OWNER_EDIT: i32 = -25244;
    const AUTH_FAILED: i32 = -25293;
    const ITEM_NOT_FOUND: i32 = -25300;
    const INTERACTION_NOT_ALLOWED: i32 = -25308;

    /// The login keychain, open with the session. The other one (`kSecUseDataProtectionKeychain`) needs an entitlement
    /// that only a provisioning profile gives.
    pub struct KeychainStore {
        pub instance: String,
    }

    fn error(e: KeychainError) -> Error {
        Error::Other(match e.code() {
            AUTH_FAILED | INVALID_OWNER_EDIT => {
                "keychain: this item was made or changed by another program".into()
            }
            INTERACTION_NOT_ALLOWED => "keychain: locked".into(),
            code => format!("keychain: {e} ({code})"),
        })
    }

    impl KeychainStore {
        fn item(&self) -> PasswordOptions {
            PasswordOptions::new_generic_password(KEYCHAIN_SERVICE, &account_id(&self.instance))
        }
    }

    impl SecretStore for KeychainStore {
        fn load(&self) -> Result<Option<Account>> {
            let secret = match generic_password(self.item()) {
                Ok(s) => s,
                Err(e) if e.code() == ITEM_NOT_FOUND => return Ok(None),
                Err(e) => return Err(error(e)),
            };
            let s = String::from_utf8(secret)
                .map_err(|_| Error::Other("keychain: account is not UTF-8".into()))?;
            Account::from_json(&s).map(Some)
        }

        fn save(&self, account: &Account) -> Result<()> {
            if !same_instance(&self.instance, &account.instance) {
                return Err(Error::Other(format!(
                    "keychain: account of {} given to the store of {}",
                    account.instance, self.instance
                )));
            }
            let secret = account.to_json();
            let mut item = self.item();
            item.set_label(&format!(
                "Twake Desktop NG — {}",
                account_id(&self.instance)
            ));
            match set_generic_password_options(secret.as_bytes(), item) {
                // The item is there, under a label the user chose.
                Err(e) if e.code() == ITEM_NOT_FOUND => {
                    set_generic_password_options(secret.as_bytes(), self.item())
                }
                r => r,
            }
            .map_err(error)?;
            // An item made by another program can be written, not read: better known now than when the service starts.
            self.load().map(|_| ())
        }

        fn delete(&self) -> Result<bool> {
            match delete_generic_password_options(self.item()) {
                Ok(()) => Ok(true),
                Err(e) if e.code() == ITEM_NOT_FOUND => Ok(false),
                Err(e) => Err(error(e)),
            }
        }

        fn describe(&self) -> String {
            "keychain".into()
        }
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use secret_service::EncryptionType;
    use secret_service::blocking::SecretService;
    use std::collections::HashMap;

    pub struct SecretServiceStore {
        /// Account this store is limited to (ADR 034); None: the only one.
        pub instance: Option<String>,
    }

    fn ss_err(e: secret_service::Error) -> Error {
        Error::Other(format!("secret service: {e}"))
    }

    fn query() -> HashMap<&'static str, &'static str> {
        HashMap::from([("application", APPLICATION), ("kind", KIND)])
    }

    fn connect() -> Result<SecretService<'static>> {
        SecretService::connect(EncryptionType::Dh).map_err(ss_err)
    }

    fn instance_of(it: &secret_service::blocking::Item<'_>) -> Option<String> {
        it.get_attributes()
            .ok()
            .and_then(|a| a.get("instance").cloned())
    }

    impl SecretServiceStore {
        /// Items of this store's account (all of ours when it is not limited), locked ones last.
        fn items<'a>(
            &self,
            ss: &'a SecretService<'a>,
        ) -> Result<Vec<secret_service::blocking::Item<'a>>> {
            let found = ss.search_items(query()).map_err(ss_err)?;
            let all = found.unlocked.into_iter().chain(found.locked);
            Ok(match &self.instance {
                Some(i) => all
                    .filter(|it| instance_of(it).is_some_and(|x| same_instance(&x, i)))
                    .collect(),
                None => all.collect(),
            })
        }

        /// Without an instance, several accounts are an error (never pick one at random).
        fn check_single(&self, items: &[secret_service::blocking::Item<'_>]) -> Result<()> {
            if self.instance.is_none() {
                let mut ids: Vec<String> = items
                    .iter()
                    .filter_map(instance_of)
                    .map(|i| account_id(&i))
                    .collect();
                ids.sort();
                ids.dedup();
                if ids.len() > 1 {
                    return Err(Error::Other(SEVERAL.into()));
                }
            }
            Ok(())
        }
    }

    impl SecretStore for SecretServiceStore {
        fn load(&self) -> Result<Option<Account>> {
            let ss = connect()?;
            let items = self.items(&ss)?;
            self.check_single(&items)?;
            let Some(item) = items.first() else {
                return Ok(None);
            };
            if item.is_locked().map_err(ss_err)? {
                // May show the keyring's unlock prompt in a desktop session.
                item.unlock().map_err(ss_err)?;
            }
            let secret = item.get_secret().map_err(ss_err)?;
            let s = String::from_utf8(secret)
                .map_err(|_| Error::Other("secret service: account is not UTF-8".into()))?;
            Account::from_json(&s).map(Some)
        }

        fn save(&self, account: &Account) -> Result<()> {
            if let Some(i) = &self.instance
                && !same_instance(i, &account.instance)
            {
                return Err(Error::Other(format!(
                    "secret service: account of {} given to the store of {i}",
                    account.instance
                )));
            }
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
            // Replace the item of the same account only: the other accounts stay (ADR 034).
            for it in ss.search_items(query()).map_err(ss_err)?.unlocked {
                if instance_of(&it).is_some_and(|i| same_instance(&i, &account.instance)) {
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
            let items = self.items(&ss)?;
            self.check_single(&items)?;
            let mut any = false;
            for it in &items {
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

    pub struct CredentialManagerStore {
        /// Account this store is limited to (ADR 034); None: the credential of an install made
        /// before ADR 034 (`twake-desktop-ng/account`).
        pub instance: Option<String>,
    }

    /// Maximum blob size of a generic credential (CRED_MAX_CREDENTIAL_BLOB_SIZE).
    const MAX_BLOB: usize = 5 * 512;

    fn not_found(e: &windows::core::Error) -> bool {
        e.code() == ERROR_NOT_FOUND.to_hresult()
    }

    fn read(target_name: &str) -> Result<Option<Account>> {
        let target = HSTRING::from(target_name);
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

    fn write(target_name: &str, account: &Account) -> Result<()> {
        let mut blob = account.to_json().into_bytes();
        if blob.len() > MAX_BLOB {
            return Err(Error::Other(format!(
                "credential manager: account too large ({} bytes > {MAX_BLOB})",
                blob.len()
            )));
        }
        let mut target: Vec<u16> = target_name.encode_utf16().chain([0]).collect();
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

    fn remove(target_name: &str) -> Result<bool> {
        let target = HSTRING::from(target_name);
        // SAFETY: valid target string.
        match unsafe { CredDeleteW(&target, CRED_TYPE_GENERIC, None) } {
            Ok(()) => Ok(true),
            Err(e) if not_found(&e) => Ok(false),
            Err(e) => Err(Error::Other(format!("credential manager: {e}"))),
        }
    }

    impl CredentialManagerStore {
        /// Credential of this account: `twake-desktop-ng/account/<id>`, or the older
        /// `twake-desktop-ng/account` when that one holds this account.
        fn target(&self) -> Result<String> {
            match &self.instance {
                None => Ok(WINDOWS_TARGET.to_owned()),
                Some(i) => {
                    let legacy = read(WINDOWS_TARGET)?;
                    if legacy.is_some_and(|a| same_instance(&a.instance, i)) {
                        Ok(WINDOWS_TARGET.to_owned())
                    } else {
                        Ok(format!("{WINDOWS_TARGET}/{}", account_id(i)))
                    }
                }
            }
        }
    }

    impl SecretStore for CredentialManagerStore {
        fn load(&self) -> Result<Option<Account>> {
            read(&self.target()?)
        }

        fn save(&self, account: &Account) -> Result<()> {
            if let Some(i) = &self.instance
                && !same_instance(i, &account.instance)
            {
                return Err(Error::Other(format!(
                    "credential manager: account of {} given to the store of {i}",
                    account.instance
                )));
            }
            write(&self.target()?, account)
        }

        fn delete(&self) -> Result<bool> {
            remove(&self.target()?)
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
    fn account_ids() {
        assert_eq!(account_id("https://Ben.Twake.app/"), "ben.twake.app");
        assert_eq!(account_id("https://ben.twake.app"), "ben.twake.app");
        assert_eq!(account_id("http://localhost:8080"), "localhost_8080");
        assert_eq!(account_id("ben.twake.app"), "ben.twake.app");
        assert!(same_instance(
            "https://ben.twake.app/",
            "https://BEN.twake.app"
        ));
        assert!(!same_instance(
            "https://ben.twake.app",
            "https://bandre.linagora.twake.app"
        ));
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

    /// In the login keychain of whoever runs the tests: two items of our own, removed at the end.
    #[cfg(target_os = "macos")]
    #[test]
    fn keychain_roundtrip() {
        struct Mine(Box<dyn SecretStore>);
        impl Drop for Mine {
            fn drop(&mut self) {
                let _ = self.0.delete();
            }
        }
        no_dialog();
        assert!(os_store().is_err(), "never picks an account");
        let instance = |n: u8| format!("https://Test{n}-{}.twake.invalid", std::process::id());
        let store = |n| Mine(os_store_for(Some(&instance(n))).unwrap());
        let account = |n, token: &str| Account {
            version: 1,
            instance: instance(n),
            access_token: token.into(),
            ..Default::default()
        };
        let (one, two) = (store(1), store(2));
        assert_eq!(one.0.load().unwrap(), None);
        // The user may have renamed the item in « Trousseaux d'accès ».
        let id = account_id(&instance(1));
        security_framework::passwords::set_generic_password(KEYCHAIN_SERVICE, &id, b"{}").unwrap();
        for token in ["wizard", "refreshed"] {
            one.0.save(&account(1, token)).unwrap();
            assert_eq!(one.0.load().unwrap(), Some(account(1, token)));
        }
        assert!(one.0.save(&account(2, "t")).is_err(), "another account");
        assert_eq!(two.0.load().unwrap(), None);
        two.0.save(&account(2, "t")).unwrap();
        assert!(one.0.delete().unwrap());
        assert!(!one.0.delete().unwrap());
        assert_eq!(two.0.load().unwrap(), Some(account(2, "t")));
    }
}
