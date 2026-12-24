//! Thin, safe-ish wrappers over the Cloud Files API (cldapi) and the WinRT
//! `Windows.Storage.Provider` registration, built directly on `windows-rs`.
//!
//! Placeholder identity (the small blob stored in the reparse point) = the local `ino` of
//! the node, in ASCII. It never changes for a row, including when a locally created item
//! receives its server id, so a placeholder always maps back to its SQLite row.

use anyhow::{Context, Result, bail};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use twake_core::store::Node;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_NO_MORE_FILES, ERROR_NOT_A_CLOUD_FILE, GENERIC_READ, HANDLE, HLOCAL,
    LocalFree,
};
use windows::Win32::Storage::CloudFilters::*;
use windows::Win32::Storage::FileSystem::*;
use windows::core::{HSTRING, PCWSTR, PWSTR};

/// Provider id (first part of the sync root id: `<provider>!<SID>!<account>`).
pub const PROVIDER_ID: &str = "TwakeDesktopNG";

pub const ATTR_PINNED: u32 = 0x0008_0000;
pub const ATTR_UNPINNED: u32 = 0x0010_0000;
pub const ATTR_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
pub const ATTR_RECALL_ON_OPEN: u32 = 0x0004_0000;
pub const ATTR_OFFLINE: u32 = 0x0000_1000;
pub const ATTR_REPARSE_POINT: u32 = 0x0000_0400;
pub const ATTR_DIRECTORY: u32 = 0x0000_0010;
pub const ATTR_READONLY: u32 = 0x0000_0001;

/// NUL-terminated UTF-16, with the `\\?\` prefix for absolute drive paths so that paths
/// longer than MAX_PATH work with every Win32 call.
pub fn wide_path(p: &Path) -> Vec<u16> {
    let s = p.as_os_str();
    let mut v: Vec<u16> = Vec::with_capacity(s.len() + 8);
    let raw: Vec<u16> = s.encode_wide().collect();
    let is_drive_abs = raw.len() >= 3 && raw[1] == b':' as u16 && raw[2] == b'\\' as u16;
    if is_drive_abs {
        v.extend("\\\\?\\".encode_utf16());
    }
    v.extend(
        raw.iter()
            .map(|&c| if c == b'/' as u16 { b'\\' as u16 } else { c }),
    );
    v.push(0);
    v
}

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Unix seconds -> FILETIME-style i64 (100 ns since 1601-01-01).
pub fn filetime(unix: i64) -> i64 {
    (unix + 11_644_473_600) * 10_000_000
}

pub fn identity_of(ino: u64) -> Vec<u8> {
    ino.to_string().into_bytes()
}

pub fn parse_identity(bytes: &[u8]) -> Option<u64> {
    std::str::from_utf8(bytes).ok()?.parse().ok()
}

/// Owned Win32 handle.
pub struct Handle(pub HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: the handle came from CreateFileW and is closed once.
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

/// Opens a file or directory without touching its data (never triggers a hydration).
/// `write` adds WRITE_DAC, the access right the Cf* mutation calls accept;
/// `exclusive` denies sharing (needed to dehydrate).
pub fn open(path: &Path, write: bool, exclusive: bool) -> Result<Handle> {
    let w = wide_path(path);
    let mut access = FILE_READ_ATTRIBUTES.0;
    if write {
        access |= 0x0004_0000; // WRITE_DAC
    }
    let share = if exclusive {
        FILE_SHARE_MODE(0)
    } else {
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
    };
    // SAFETY: valid NUL-terminated path; returned handle is owned by `Handle`.
    let h = unsafe {
        CreateFileW(
            PCWSTR(w.as_ptr()),
            access,
            share,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            None,
        )
    }
    .with_context(|| format!("open {}", path.display()))?;
    Ok(Handle(h))
}

/// Placeholder state of a local item.
#[derive(Debug, Clone)]
pub struct PhInfo {
    /// `ino` stored in the placeholder identity (None: unreadable identity).
    pub ino: Option<u64>,
    pub in_sync: bool,
    /// CF_PIN_STATE value (0 unspecified, 1 pinned, 2 unpinned, 3 excluded, 4 inherit).
    pub pin: i32,
    pub on_disk: i64,
    /// NTFS file id and [`DirEntry::stamp`] fingerprint of the entry, read on the same handle
    /// (None if that read failed).
    pub stamp: Option<(i64, i64)>,
}

/// Reads the placeholder info of `path`; `Ok(None)` if it is not a placeholder.
pub fn placeholder_info(path: &Path) -> Result<Option<PhInfo>> {
    let h = open(path, false, false)?;
    let mut buf = vec![0u8; 4096 + std::mem::size_of::<CF_PLACEHOLDER_STANDARD_INFO>()];
    let mut len = 0u32;
    // SAFETY: buffer large enough for the standard info plus a 4 KB identity.
    let r = unsafe {
        CfGetPlaceholderInfo(
            h.0,
            CF_PLACEHOLDER_INFO_STANDARD,
            buf.as_mut_ptr() as *mut _,
            buf.len() as u32,
            Some(&mut len),
        )
    };
    if let Err(e) = r {
        if e.code() == ERROR_NOT_A_CLOUD_FILE.to_hresult() {
            return Ok(None);
        }
        return Err(e).with_context(|| format!("CfGetPlaceholderInfo {}", path.display()));
    }
    // SAFETY: the API filled a CF_PLACEHOLDER_STANDARD_INFO at the start of `buf`.
    let info = unsafe { &*(buf.as_ptr() as *const CF_PLACEHOLDER_STANDARD_INFO) };
    let off = std::mem::offset_of!(CF_PLACEHOLDER_STANDARD_INFO, FileIdentity);
    let idlen = (info.FileIdentityLength as usize).min(buf.len() - off);
    let ident = &buf[off..off + idlen];
    let mut bh = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: valid handle and output struct.
    let stamp = unsafe { GetFileInformationByHandle(h.0, &mut bh) }
        .ok()
        .map(|_| {
            let ft = |f: windows::Win32::Foundation::FILETIME| {
                ((f.dwHighDateTime as i64) << 32) | f.dwLowDateTime as i64
            };
            let e = DirEntry {
                name: String::new(),
                attrs: bh.dwFileAttributes,
                fid: ((bh.nFileIndexHigh as i64) << 32) | bh.nFileIndexLow as i64,
                creation: ft(bh.ftCreationTime),
                last_write: ft(bh.ftLastWriteTime),
                size: ((bh.nFileSizeHigh as i64) << 32) | bh.nFileSizeLow as i64,
            };
            (e.fid, e.stamp())
        });
    Ok(Some(PhInfo {
        ino: parse_identity(ident),
        in_sync: info.InSyncState == CF_IN_SYNC_STATE_IN_SYNC,
        pin: info.PinState.0,
        on_disk: info.OnDiskDataSize,
        stamp,
    }))
}

/// Sets or clears FILE_ATTRIBUTE_READONLY on `path` (the other settable attributes are kept).
/// Used on the files of a read-only shared drive or folder: editors then open them read-only.
/// Returns whether the attribute changed. The Cf* calls of the engine (WRITE_DAC handles) are
/// not affected by it; deleting the file is ([`remove_file`] clears it first).
pub fn set_readonly(path: &Path, on: bool) -> Result<bool> {
    let w = wide_path(path);
    // SAFETY: valid NUL-terminated path.
    let a = unsafe { GetFileAttributesW(PCWSTR(w.as_ptr())) };
    if a == INVALID_FILE_ATTRIBUTES {
        bail!("GetFileAttributes {}: not found", path.display());
    }
    if (a & ATTR_READONLY != 0) == on {
        return Ok(false);
    }
    // Only these can be set by SetFileAttributes (readonly, hidden, system, archive,
    // temporary, not content indexed, pinned, unpinned).
    let settable = 0x1 | 0x2 | 0x4 | 0x20 | 0x100 | 0x2000 | ATTR_PINNED | ATTR_UNPINNED;
    let mut want = a & settable;
    if on {
        want |= ATTR_READONLY;
    } else {
        want &= !ATTR_READONLY;
    }
    if want == 0 {
        want = FILE_ATTRIBUTE_NORMAL.0;
    }
    // SAFETY: valid NUL-terminated path.
    unsafe { SetFileAttributesW(PCWSTR(w.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(want)) }
        .with_context(|| format!("SetFileAttributes {}", path.display()))?;
    Ok(true)
}

/// Free bytes for the user on the volume holding `path` (None when unknown).
pub fn free_bytes(path: &Path) -> Option<u64> {
    let w = wide_path(path);
    let mut free = 0u64;
    // SAFETY: valid NUL-terminated path and output pointer.
    unsafe { GetDiskFreeSpaceExW(PCWSTR(w.as_ptr()), Some(&mut free as *mut u64), None, None) }
        .ok()?;
    Some(free)
}

/// Deletes a file, read-only or not (the files of a read-only drive carry the attribute).
pub fn remove_file(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(path) {
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            if set_readonly(path, false).unwrap_or(false) {
                std::fs::remove_file(path)
            } else {
                Err(e)
            }
        }
        r => r,
    }
}

fn basic_info(node: &Node) -> FILE_BASIC_INFO {
    let t = filetime(node.mtime.max(0));
    FILE_BASIC_INFO {
        CreationTime: t,
        LastAccessTime: t,
        LastWriteTime: t,
        ChangeTime: t,
        FileAttributes: if node.is_dir() {
            FILE_ATTRIBUTE_DIRECTORY.0
        } else {
            FILE_ATTRIBUTE_NORMAL.0
        },
    }
}

fn metadata(node: &Node) -> CF_FS_METADATA {
    CF_FS_METADATA {
        BasicInfo: basic_info(node),
        FileSize: if node.is_dir() { 0 } else { node.size as i64 },
    }
}

/// Creates the placeholders of several children of `parent` in ONE `CfCreatePlaceholders`
/// call (a first sync creates ~115 000 of them: one call per item cost about a third of the
/// time). Returns, per node and in order, whether it was created.
///
/// `read_only`: the nodes (files) to create with FILE_ATTRIBUTE_READONLY (read-only drive).
pub fn create_placeholders(
    parent: &Path,
    nodes: &[&Node],
    read_only: &dyn Fn(&Node) -> bool,
) -> Result<Vec<Result<()>>> {
    if nodes.is_empty() {
        return Ok(Vec::new());
    }
    let base = wide_path(parent);
    let names: Vec<Vec<u16>> = nodes.iter().map(|n| wide(&n.name)).collect();
    let idents: Vec<Vec<u8>> = nodes.iter().map(|n| identity_of(n.ino)).collect();
    let mut infos: Vec<CF_PLACEHOLDER_CREATE_INFO> = nodes
        .iter()
        .enumerate()
        .map(|(i, n)| {
            let mut flags = CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC;
            if n.is_dir() {
                flags |= CF_PLACEHOLDER_CREATE_FLAG_DISABLE_ON_DEMAND_POPULATION;
            }
            let mut md = metadata(n);
            if !n.is_dir() && read_only(n) {
                md.BasicInfo.FileAttributes = ATTR_READONLY;
            }
            CF_PLACEHOLDER_CREATE_INFO {
                RelativeFileName: PCWSTR(names[i].as_ptr()),
                FsMetadata: md,
                FileIdentity: idents[i].as_ptr() as *const _,
                FileIdentityLength: idents[i].len() as u32,
                Flags: flags,
                Result: Default::default(),
                CreateUsn: 0,
            }
        })
        .collect();
    let mut done = 0u32;
    // SAFETY: `names` and `idents` outlive the call; one info per node.
    let r = unsafe {
        CfCreatePlaceholders(
            PCWSTR(base.as_ptr()),
            &mut infos,
            CF_CREATE_FLAG_NONE,
            Some(&mut done),
        )
    };
    // On a partial failure the call fails but each entry has its own result.
    if let Err(e) = r
        && done == 0
        && infos.iter().all(|i| i.Result.is_ok())
    {
        return Err(e).with_context(|| format!("CfCreatePlaceholders {}", parent.display()));
    }
    Ok(infos
        .iter()
        .zip(nodes)
        .map(|(i, n)| {
            i.Result
                .ok()
                .with_context(|| format!("placeholder {}\\{}", parent.display(), n.name))
        })
        .collect())
}

/// Turns a regular local file/directory into a placeholder with identity `ino`.
pub fn convert(path: &Path, ino: u64, in_sync: bool) -> Result<()> {
    let h = open(path, true, false)?;
    let ident = identity_of(ino);
    let flags = if in_sync {
        CF_CONVERT_FLAG_MARK_IN_SYNC
    } else {
        CF_CONVERT_FLAG_NONE
    };
    // SAFETY: valid handle and identity buffer.
    unsafe {
        CfConvertToPlaceholder(
            h.0,
            Some(ident.as_ptr() as *const _),
            ident.len() as u32,
            flags,
            None,
            None,
        )
    }
    .with_context(|| format!("CfConvertToPlaceholder {}", path.display()))
}

/// Updates the metadata (size, times) and identity of a placeholder, marks it in sync,
/// and dehydrates it if `dehydrate` (its content changed on the server).
pub fn update(path: &Path, node: &Node, dehydrate: bool) -> Result<()> {
    let h = open(path, true, dehydrate)?;
    let ident = identity_of(node.ino);
    let md = metadata(node);
    let mut flags = CF_UPDATE_FLAG_MARK_IN_SYNC;
    if dehydrate {
        flags |= CF_UPDATE_FLAG_DEHYDRATE;
    }
    // SAFETY: valid handle, metadata and identity buffers.
    unsafe {
        CfUpdatePlaceholder(
            h.0,
            Some(&md),
            Some(ident.as_ptr() as *const _),
            ident.len() as u32,
            None,
            flags,
            None,
            None,
        )
    }
    .with_context(|| format!("CfUpdatePlaceholder {}", path.display()))
}

/// Re-labels a placeholder with another identity (metadata untouched), not in sync.
pub fn set_identity(path: &Path, ino: u64) -> Result<()> {
    let h = open(path, true, false)?;
    let ident = identity_of(ino);
    // SAFETY: valid handle and identity buffer.
    unsafe {
        CfUpdatePlaceholder(
            h.0,
            None,
            Some(ident.as_ptr() as *const _),
            ident.len() as u32,
            None,
            CF_UPDATE_FLAG_CLEAR_IN_SYNC,
            None,
            None,
        )
    }
    .with_context(|| format!("CfUpdatePlaceholder(identity) {}", path.display()))
}

pub fn set_in_sync(path: &Path) -> Result<()> {
    let h = open(path, true, false)?;
    // SAFETY: valid handle.
    unsafe {
        CfSetInSyncState(
            h.0,
            CF_IN_SYNC_STATE_IN_SYNC,
            CF_SET_IN_SYNC_FLAG_NONE,
            None,
        )
    }
    .with_context(|| format!("CfSetInSyncState {}", path.display()))
}

pub fn set_pin(path: &Path, pin: CF_PIN_STATE) -> Result<()> {
    let h = open(path, true, false)?;
    // SAFETY: valid handle.
    unsafe { CfSetPinState(h.0, pin, CF_SET_PIN_FLAG_NONE, None) }
        .with_context(|| format!("CfSetPinState {}", path.display()))
}

/// Frees the local content of a file (stays a placeholder, "online only").
pub fn dehydrate(path: &Path) -> Result<()> {
    let h = open(path, true, true)?;
    // SAFETY: valid handle.
    unsafe { CfDehydratePlaceholder(h.0, 0, -1, CF_DEHYDRATE_FLAG_NONE, None) }
        .with_context(|| format!("CfDehydratePlaceholder {}", path.display()))
}

/// Downloads the whole content (blocks until our FETCH_DATA callback is done).
pub fn hydrate(path: &Path) -> Result<()> {
    let w = wide_path(path);
    // A data handle is needed here: plain read access, no data is read by us.
    // SAFETY: valid path, handle owned by `Handle`.
    let h = unsafe {
        CreateFileW(
            PCWSTR(w.as_ptr()),
            GENERIC_READ.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            None,
        )
    }
    .with_context(|| format!("open {}", path.display()))?;
    let h = Handle(h);
    // SAFETY: valid handle.
    unsafe { CfHydratePlaceholder(h.0, 0, -1, CF_HYDRATE_FLAG_NONE, None) }
        .with_context(|| format!("CfHydratePlaceholder {}", path.display()))
}

/// SID string of the current user (part of the sync root id).
pub fn user_sid() -> Result<String> {
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::Win32::Security::{GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    // SAFETY: standard token query sequence; buffers sized by the first call.
    unsafe {
        let mut tok = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut tok)?;
        let tok = Handle(tok);
        let mut len = 0u32;
        let _ = GetTokenInformation(tok.0, TokenUser, None, 0, &mut len);
        let mut buf = vec![0u8; len as usize];
        GetTokenInformation(
            tok.0,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut _),
            len,
            &mut len,
        )?;
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut s = PWSTR::null();
        ConvertSidToStringSidW(user.User.Sid, &mut s)?;
        let out = s.to_string()?;
        let _ = LocalFree(Some(HLOCAL(s.0 as *mut _)));
        Ok(out)
    }
}

/// Sync root id: `TwakeDesktopNG!<SID>!<account>`.
pub fn sync_root_id(account: &str) -> Result<String> {
    let account: String = account
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    Ok(format!("{PROVIDER_ID}!{}!{account}", user_sid()?))
}

/// Custom state column definitions (StorageProviderItemProperty ids).
pub const PROP_STATE: i32 = 1;

pub fn init_com() {
    use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};
    // SAFETY: per-thread runtime init; "already initialized" is fine.
    unsafe {
        let _ = RoInitialize(RO_INIT_MULTITHREADED);
    }
}

/// Registers (or updates) the sync root with the shell (navigation pane entry, status
/// column, "Always keep on this device" / "Free up space").
pub fn register(
    root: &Path,
    id: &str,
    display_name: &str,
    icon: &str,
    recycle_bin: Option<&str>,
) -> Result<()> {
    use windows::Storage::Provider::*;
    use windows::Storage::StorageFolder;
    init_com();
    let folder = StorageFolder::GetFolderFromPathAsync(&HSTRING::from(root.as_os_str()))?
        .join()
        .with_context(|| format!("StorageFolder {}", root.display()))?;
    let info = StorageProviderSyncRootInfo::new()?;
    info.SetId(&HSTRING::from(id))?;
    info.SetPath(&folder)?;
    info.SetDisplayNameResource(&HSTRING::from(display_name))?;
    info.SetIconResource(&HSTRING::from(icon))?;
    info.SetHydrationPolicy(StorageProviderHydrationPolicy::Full)?;
    info.SetHydrationPolicyModifier(
        StorageProviderHydrationPolicyModifier::AutoDehydrationAllowed,
    )?;
    info.SetPopulationPolicy(StorageProviderPopulationPolicy::AlwaysFull)?;
    info.SetInSyncPolicy(
        StorageProviderInSyncPolicy::FileCreationTime
            | StorageProviderInSyncPolicy::DirectoryCreationTime
            | StorageProviderInSyncPolicy::FileLastWriteTime,
    )?;
    info.SetHardlinkPolicy(StorageProviderHardlinkPolicy::None)?;
    info.SetShowSiblingsAsGroup(false)?;
    info.SetVersion(&HSTRING::from(env!("CARGO_PKG_VERSION")))?;
    // Opaque context blob (required by some shell versions): the account name.
    let ctx = windows::Security::Cryptography::CryptographicBuffer::ConvertStringToBinary(
        &HSTRING::from(id),
        windows::Security::Cryptography::BinaryStringEncoding::Utf8,
    )?;
    info.SetContext(&ctx)?;
    // Where Explorer sends the user to recover deleted items: the Twake trash (web).
    if let Some(url) = recycle_bin {
        info.SetRecycleBinUri(&windows::Foundation::Uri::CreateUri(&HSTRING::from(url))?)?;
    }
    let def = StorageProviderItemPropertyDefinition::new()?;
    def.SetId(PROP_STATE)?;
    def.SetDisplayNameResource(&HSTRING::from("État Twake"))?;
    info.StorageProviderItemPropertyDefinitions()?
        .Append(&def)?;
    StorageProviderSyncRootManager::Register(&info)
        .context("StorageProviderSyncRootManager::Register")?;
    Ok(())
}

pub fn unregister(id: &str) -> Result<()> {
    use windows::Storage::Provider::StorageProviderSyncRootManager;
    init_com();
    StorageProviderSyncRootManager::Unregister(&HSTRING::from(id)).context("Unregister")?;
    Ok(())
}

/// Ids and paths of the sync roots registered for this user.
pub fn list_sync_roots() -> Result<Vec<(String, String)>> {
    use windows::Storage::Provider::StorageProviderSyncRootManager;
    init_com();
    let mut out = Vec::new();
    for info in StorageProviderSyncRootManager::GetCurrentSyncRoots()? {
        let path = info
            .Path()
            .and_then(|p| p.Path())
            .map(|p| p.to_string())
            .unwrap_or_default();
        out.push((info.Id()?.to_string(), path));
    }
    Ok(out)
}

/// Sets (or clears, with `None`) the custom state shown in the "État Twake" column.
pub fn set_custom_state(path: &Path, state: Option<(&str, &str)>) -> Result<()> {
    use windows::Storage::Provider::{StorageProviderItemProperties, StorageProviderItemProperty};
    use windows::Storage::{IStorageItem, StorageFile, StorageFolder};
    init_com();
    let hp = HSTRING::from(path.as_os_str());
    let item: IStorageItem = if path.is_dir() {
        windows_core::Interface::cast(&StorageFolder::GetFolderFromPathAsync(&hp)?.join()?)?
    } else {
        windows_core::Interface::cast(&StorageFile::GetFileFromPathAsync(&hp)?.join()?)?
    };
    let mut props = Vec::new();
    if let Some((value, icon)) = state {
        let p = StorageProviderItemProperty::new()?;
        p.SetId(PROP_STATE)?;
        p.SetValue(&HSTRING::from(value))?;
        p.SetIconResource(&HSTRING::from(icon))?;
        props.push(Some(p));
    }
    let it: windows_collections::IIterable<StorageProviderItemProperty> = props.into();
    StorageProviderItemProperties::SetAsync(&item, &it)?
        .join()
        .with_context(|| format!("StorageProviderItemProperties::SetAsync {}", path.display()))?;
    Ok(())
}

/// Asks Explorer to refresh the icon/state of `path`.
pub fn shell_refresh(path: &Path) {
    use windows::Win32::UI::Shell::{SHCNE_UPDATEITEM, SHCNF_PATHW, SHChangeNotify};
    let w = wide(&path.to_string_lossy());
    // SAFETY: valid NUL-terminated path.
    unsafe {
        SHChangeNotify(
            SHCNE_UPDATEITEM,
            SHCNF_PATHW,
            Some(w.as_ptr() as *const _),
            None,
        )
    };
}

pub fn ensure_dir(p: &Path) -> Result<PathBuf> {
    std::fs::create_dir_all(p).with_context(|| format!("mkdir {}", p.display()))?;
    if !p.is_dir() {
        bail!("{}: not a directory", p.display());
    }
    Ok(p.to_owned())
}

/// One entry of a directory, as listed by [`list_dir`]: everything the engine needs to tell
/// an unchanged item without opening it.
#[derive(Debug, Clone)]
pub struct DirEntry {
    pub name: String,
    pub attrs: u32,
    /// NTFS file id (kept by renames and moves inside the volume, new for a new file).
    pub fid: i64,
    pub creation: i64,
    pub last_write: i64,
    pub size: i64,
}

impl DirEntry {
    pub fn is_dir(&self) -> bool {
        self.attrs & ATTR_DIRECTORY != 0
    }

    /// Fingerprint of what clears a placeholder's in-sync state (content written, times set
    /// by a copy or an editor): the file id, creation and last write times, size. Directories:
    /// file id and creation time only (their last write time changes with their children).
    pub fn stamp(&self) -> i64 {
        if self.is_dir() {
            stamp_of(self.fid, self.creation, 0, -1)
        } else {
            stamp_of(self.fid, self.creation, self.last_write, self.size)
        }
    }
}

/// FNV-1a over the fields (stable across versions: stored in `vfs.db`).
pub fn stamp_of(fid: i64, creation: i64, last_write: i64, size: i64) -> i64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for v in [fid, creation, last_write, size] {
        for b in v.to_le_bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    }
    h as i64
}

/// Lists a directory with ONE handle and a few `GetFileInformationByHandleEx(
/// FileIdBothDirectoryInfo)` calls (64 KiB of entries each): names, attributes, times, sizes
/// and NTFS file ids, without opening any child (opening each placeholder to read its
/// identity cost about 20 s per walk of 115 000 items). `.` and `..` are left out.
pub fn list_dir(dir: &Path) -> Result<Vec<DirEntry>> {
    let w = wide_path(dir);
    // SAFETY: valid NUL-terminated path; returned handle is owned by `Handle`.
    let h = unsafe {
        CreateFileW(
            PCWSTR(w.as_ptr()),
            FILE_LIST_DIRECTORY.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            None,
        )
    }
    .with_context(|| format!("open {}", dir.display()))?;
    let h = Handle(h);
    // 8-byte aligned buffer (the records hold i64 fields).
    let mut buf = vec![0u64; 64 * 1024 / 8];
    let mut out = Vec::new();
    let mut class = FileIdBothDirectoryRestartInfo;
    loop {
        // SAFETY: valid directory handle, buffer valid for its length.
        let r = unsafe {
            GetFileInformationByHandleEx(
                h.0,
                class,
                buf.as_mut_ptr() as *mut _,
                (buf.len() * 8) as u32,
            )
        };
        class = FileIdBothDirectoryInfo;
        if let Err(e) = r {
            if e.code() == ERROR_NO_MORE_FILES.to_hresult() {
                break;
            }
            return Err(e).with_context(|| format!("list {}", dir.display()));
        }
        let bytes = buf.as_ptr() as *const u8;
        let mut off = 0usize;
        loop {
            // SAFETY: the call wrote a chain of FILE_ID_BOTH_DIR_INFO records.
            let info = unsafe { &*(bytes.add(off) as *const FILE_ID_BOTH_DIR_INFO) };
            let n = info.FileNameLength as usize / 2;
            // SAFETY: FileName holds FileNameLength bytes of UTF-16.
            let name = unsafe { std::slice::from_raw_parts(info.FileName.as_ptr(), n) };
            let name = String::from_utf16_lossy(name);
            if name != "." && name != ".." {
                out.push(DirEntry {
                    name,
                    attrs: info.FileAttributes,
                    fid: info.FileId,
                    creation: info.CreationTime,
                    last_write: info.LastWriteTime,
                    size: info.EndOfFile,
                });
            }
            if info.NextEntryOffset == 0 {
                break;
            }
            off += info.NextEntryOffset as usize;
        }
    }
    Ok(out)
}

/// One entry, listed from its parent directory (see [`list_dir`]); None if it does not exist.
pub fn stat_entry(path: &Path) -> Option<DirEntry> {
    let w = wide_path(path);
    let mut fd = WIN32_FIND_DATAW::default();
    // SAFETY: valid path, output struct; the search handle is closed below.
    let h = unsafe {
        FindFirstFileExW(
            PCWSTR(w.as_ptr()),
            FindExInfoBasic,
            &mut fd as *mut _ as *mut _,
            FindExSearchNameMatch,
            None,
            FIND_FIRST_EX_FLAGS(0),
        )
    }
    .ok()?;
    // SAFETY: handle returned by FindFirstFileExW.
    unsafe {
        let _ = FindClose(h);
    }
    let ft = |f: windows::Win32::Foundation::FILETIME| {
        ((f.dwHighDateTime as i64) << 32) | f.dwLowDateTime as i64
    };
    let n = fd.cFileName.iter().position(|&c| c == 0).unwrap_or(0);
    Some(DirEntry {
        name: String::from_utf16_lossy(&fd.cFileName[..n]),
        attrs: fd.dwFileAttributes,
        fid: 0, // not given by FindFirstFile: never matches a recorded stamp
        creation: ft(fd.ftCreationTime),
        last_write: ft(fd.ftLastWriteTime),
        size: ((fd.nFileSizeHigh as i64) << 32) | fd.nFileSizeLow as i64,
    })
}

/// Current path of the file whose NTFS id is `fid` on the volume of `root`, if it still
/// exists (deleted files are not found; the id carries a sequence number, so a reused
/// record is another id). Used before trashing an item missing from its place: found
/// elsewhere in the sync root, it was moved (a notification was lost), not deleted.
pub fn path_of_file_id(root: &Path, fid: i64) -> Option<PathBuf> {
    let vol = open(root, false, false).ok()?;
    let desc = FILE_ID_DESCRIPTOR {
        dwSize: std::mem::size_of::<FILE_ID_DESCRIPTOR>() as u32,
        Type: FileIdType,
        Anonymous: FILE_ID_DESCRIPTOR_0 { FileId: fid },
    };
    // SAFETY: valid volume hint handle and descriptor; the handle is owned by `Handle`.
    let h = unsafe {
        OpenFileById(
            vol.0,
            &desc,
            FILE_READ_ATTRIBUTES.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            FILE_FLAG_BACKUP_SEMANTICS,
        )
    }
    .ok()?;
    let h = Handle(h);
    let mut buf = vec![0u16; 1024];
    loop {
        // SAFETY: valid handle, buffer valid for its length.
        let n = unsafe {
            GetFinalPathNameByHandleW(
                h.0,
                &mut buf,
                GETFINALPATHNAMEBYHANDLE_FLAGS(FILE_NAME_NORMALIZED.0 | VOLUME_NAME_DOS.0),
            )
        } as usize;
        if n == 0 {
            return None;
        }
        if n < buf.len() {
            let s = String::from_utf16_lossy(&buf[..n]);
            let s = s.strip_prefix("\\\\?\\").unwrap_or(&s).to_owned();
            return Some(PathBuf::from(s));
        }
        buf.resize(n + 1, 0);
    }
}
