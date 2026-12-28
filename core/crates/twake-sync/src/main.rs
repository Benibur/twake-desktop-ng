//! `twake-sync`: Twake Desktop NG sync service prototype (Linux).
//!
//! Commands: `sync` (pull the remote tree into SQLite), `ls` (browse the local tree, offline),
//! `stats`, `changed-since`, `mount` (FUSE 3 mount + sync engine + JSON-RPC API), `pin` /
//! `unpin`, `conflicts`, `rpc` (tiny JSON-RPC client), `ops`, `push`, `dump`.

mod fs;
mod kcache;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use twake_core::api::Client;
use twake_core::cache::ContentCache;
use twake_core::secrets::{Account, FileStore, SecretStore};
use twake_core::store::Store;
use twake_core::{PERSONAL_FEED, sync};
use twake_service::{engine, rpc};

#[derive(Parser)]
#[command(version, about = "Twake Desktop NG sync service (prototype)")]
struct Cli {
    /// Directory of the SQLite database, pending folder and API socket
    /// (default: ~/.local/share/twake-desktop).
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,
    /// Content cache directory (default: ~/.cache/twake-desktop).
    #[arg(long, global = true)]
    cache_dir: Option<PathBuf>,
    /// JSON file with the account ("instance", "access_token", optionally the OAuth client
    /// and "refresh_token"; the output of `bin/stack token` works). Defaults to
    /// $TWAKE_TOKEN_FILE; without it, the account is read from the OS secret store
    /// (Secret Service), where the app's wizard stores it.
    #[arg(long, global = true)]
    token_file: Option<PathBuf>,
    /// Account of this service in the OS secret store, by the address of its space
    /// (`https://ben.twake.app`; ADR 034, several accounts on one computer). Defaults to
    /// $TWAKE_INSTANCE; without it, the store must hold a single account.
    #[arg(long, global = true)]
    instance: Option<String>,
    /// Verbose logs (-v: debug, -vv: trace).
    #[arg(short, long, global = true, action = clap::ArgAction::Count)]
    verbose: u8,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Pull remote changes into the local database (initial or incremental); prints JSON stats.
    Sync {
        #[arg(long, default_value_t = sync::PAGE_SIZE)]
        page_size: u32,
        /// Also discover sharings and pull the shared drives.
        #[arg(long)]
        all_feeds: bool,
    },
    /// List a directory of the local tree (works offline).
    Ls {
        #[arg(default_value = "/")]
        path: String,
        #[arg(short = 'R', long)]
        recursive: bool,
    },
    /// Counts of the local tree (JSON).
    Stats,
    /// Nodes written locally after the given local_seq (JSON lines).
    ChangedSince { local_seq: i64 },
    /// Benchmark: ingest N synthetic changes (no network) into a fresh database.
    #[command(hide = true)]
    BenchIngest {
        #[arg(long, default_value_t = 100_000)]
        count: u64,
        #[arg(long, default_value_t = 2000)]
        page_size: u64,
    },
    /// Mount the drive with FUSE 3 until SIGINT/SIGTERM or an external unmount.
    Mount {
        mountpoint: PathBuf,
        /// Seconds between two pulls of the changes feed (0: never). The realtime
        /// WebSocket triggers pulls in between.
        #[arg(long, default_value_t = 30)]
        poll: u64,
        /// FUSE worker threads (a download does not block browsing).
        #[arg(long, default_value_t = 4)]
        threads: usize,
        /// Concurrent requests when sending file changes.
        #[arg(long, default_value_t = 4)]
        parallel: usize,
        /// Mount read-only (no local changes).
        #[arg(long)]
        read_only: bool,
        /// Do not use the realtime WebSocket (polling only).
        #[arg(long)]
        no_realtime: bool,
        /// Do not watch the network state (rtnetlink / NetworkManager).
        #[arg(long)]
        no_netwatch: bool,
        /// Seconds to wait for the secret store (session bus, keyring) at start.
        #[arg(long, default_value_t = 60)]
        wait_account: u64,
        /// Do not push remote changes into the kernel cache (FUSE notifications):
        /// they become visible after the entry/attribute validity (`--ttl`).
        #[arg(long)]
        no_kernel_inval: bool,
        /// Validity of entries and attributes in the kernel cache, in seconds.
        #[arg(long, default_value_t = 5.0)]
        ttl: f64,
    },
    /// Visible tree of the local database as JSON (same shape as tests/core/walk_server.py).
    Dump,
    /// Local operations queued for the server (offline queue), JSON lines.
    Ops {
        /// Also show parked ops (conflict, failed).
        #[arg(long)]
        all: bool,
    },
    /// Run the pending ops once (upload local changes); prints JSON stats.
    Push,
    /// Keep an item (and everything below it) always available offline. PATH is a path in
    /// the mount (its `user.twake.id` is used) or a drive path ("/Documents/x").
    Pin { path: PathBuf },
    /// Remove the "always available" flag.
    Unpin { path: PathBuf },
    /// Open conflicts (JSON lines), or resolve one: `conflicts --resolve ID mine|server|keep_both`.
    Conflicts {
        #[arg(long, num_args = 2, value_names = ["ID", "CHOICE"])]
        resolve: Option<Vec<String>>,
    },
    /// The OAuth account in the secret store (written by the app's wizard).
    Account {
        #[command(subcommand)]
        cmd: AccountCmd,
    },
    /// Call the running service's JSON-RPC API: `rpc status`, `rpc activity '{"limit":5}'`,
    /// `rpc subscribe --follow`.
    Rpc {
        method: String,
        #[arg(default_value = "{}")]
        params: String,
        /// Keep printing notifications (for `subscribe`).
        #[arg(long)]
        follow: bool,
    },
}

#[derive(Subcommand)]
enum AccountCmd {
    /// Store the account read as JSON on stdin (schema: core/README.md « Compte et jetons »).
    Save,
    /// Print the account without its secrets (with --secrets: the full JSON, for the app).
    Show {
        #[arg(long)]
        secrets: bool,
    },
    /// Delete the account from the store.
    Delete,
    /// Renew the access token now (refresh_token grant) and store it.
    Refresh,
}

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

/// Store of the account: the token file if one is given, else the OS secret store.
fn secret_store(cli: &Cli) -> Result<Arc<dyn SecretStore>> {
    let path = cli
        .token_file
        .clone()
        .or_else(|| std::env::var_os("TWAKE_TOKEN_FILE").map(PathBuf::from));
    let instance = cli
        .instance
        .clone()
        .or_else(|| std::env::var("TWAKE_INSTANCE").ok())
        .filter(|i| !i.is_empty());
    Ok(match path {
        Some(p) => Arc::new(FileStore::new(p)),
        None => Arc::from(twake_core::secrets::os_store_for(instance.as_deref())?),
    })
}

/// The account, or None when the store has none. A token file must exist.
fn credentials(cli: &Cli) -> Result<Option<(Account, Arc<dyn SecretStore>)>> {
    let store = secret_store(cli)?;
    let acc = store
        .load()
        .with_context(|| format!("reading the account ({})", store.describe()))?;
    if acc.is_none() && cli.token_file.is_some() {
        bail!("{}: no such token file", store.describe());
    }
    Ok(acc.map(|a| (a, store)))
}

/// Like [`credentials`], for the service: the secret store may not be reachable yet (session
/// bus or keyring not ready when a user service starts): retried for `wait`.
fn credentials_wait(cli: &Cli, wait: Duration) -> Result<Option<(Account, Arc<dyn SecretStore>)>> {
    let t0 = std::time::Instant::now();
    loop {
        match credentials(cli) {
            Ok(c) => return Ok(c),
            Err(e) if t0.elapsed() < wait => {
                tracing::warn!("secret store not ready, retrying: {e:#}");
                std::thread::sleep(Duration::from_secs(2));
            }
            Err(e) => return Err(e),
        }
    }
}

fn client_of(acc: Account, store: Arc<dyn SecretStore>) -> Result<Client> {
    Ok(Client::with_account(acc, store)?)
}

fn client(cli: &Cli) -> Result<Client> {
    let (acc, store) = credentials(cli)?
        .context("no account: run the Twake Desktop NG wizard, or pass --token-file")?;
    client_of(acc, store)
}

fn account_cmd(cli: &Cli, cmd: &AccountCmd) -> Result<()> {
    use twake_core::secrets::AccountAction;
    let action = match cmd {
        AccountCmd::Save => {
            let mut json = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut json)?;
            AccountAction::Save(json)
        }
        AccountCmd::Show { secrets } => AccountAction::Show { secrets: *secrets },
        AccountCmd::Delete => AccountAction::Delete,
        AccountCmd::Refresh => AccountAction::Refresh,
    };
    let code = twake_core::secrets::account_command(secret_store(cli)?, action)?;
    if code != 0 {
        std::process::exit(code);
    }
    Ok(())
}

/// Closes the file descriptors inherited beyond stdin, stdout and stderr. When the app starts the
/// service itself (no systemd user session), Chromium's descriptors are not close-on-exec: the
/// detached service kept the app's LevelDB locks, GPU caches and IPC sockets open after the app
/// quit, so a relaunched app (which now keeps the running service, A.2) could not lock its own
/// storage, and a test driver waiting for the app's pipes to close never returned.
#[cfg(target_os = "linux")]
fn close_inherited_fds() {
    let fds: Vec<i32> = match std::fs::read_dir("/proc/self/fd") {
        Ok(rd) => rd
            .filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
            .filter(|&fd| fd > 2)
            .collect(),
        Err(_) => return,
    };
    for fd in fds {
        // SAFETY: nothing of this process is open yet (first call of main); the descriptor
        // of the directory listing itself is already closed (EBADF, ignored).
        unsafe { libc::close(fd) };
    }
}

/// What the service writes (database with the names of the files, pending contents, cache,
/// status) is readable by the user only, whatever the session's umask (EDGE-SE-01): files 600,
/// folders 700. Folders made by an earlier version with looser rights are closed too (their
/// content is then out of reach of the other users).
#[cfg(unix)]
fn private_dirs(dirs: &[&Path]) {
    use std::os::unix::fs::PermissionsExt;
    // SAFETY: umask only sets the process's file mode creation mask.
    unsafe { libc::umask(0o077) };
    for d in dirs {
        if let Ok(m) = std::fs::metadata(d)
            && m.permissions().mode() & 0o077 != 0
        {
            match std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700)) {
                Ok(()) => tracing::info!(dir = %d.display(), "folder made private (700)"),
                Err(e) => tracing::warn!(dir = %d.display(), "cannot make the folder private: {e}"),
            }
        }
    }
}

fn main() -> Result<()> {
    #[cfg(target_os = "linux")]
    close_inherited_fds();
    // Text extraction child of the full-text indexer (`twake_index::sandbox`): hidden, before
    // any setup (no logging, no data directory).
    let argv: Vec<String> = std::env::args().collect();
    if argv.get(1).map(String::as_str) == Some("extract") {
        std::process::exit(twake_index::sandbox::child_main(&argv[2..]));
    }
    let cli = Cli::parse();
    let level = match cli.verbose {
        0 => tracing::Level::INFO,
        1 => tracing::Level::DEBUG,
        _ => tracing::Level::TRACE,
    };
    let ansi = std::io::IsTerminal::is_terminal(&std::io::stderr());
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_ansi(ansi)
        .with_max_level(level)
        .init();

    let data_dir = cli
        .data_dir
        .clone()
        .unwrap_or_else(|| home().join(".local/share/twake-desktop"));
    let cache_dir = cli
        .cache_dir
        .clone()
        .unwrap_or_else(|| home().join(".cache/twake-desktop"));
    let db_path = data_dir.join("twake.db");
    #[cfg(unix)]
    private_dirs(&[&data_dir, &cache_dir]);

    match &cli.cmd {
        Cmd::Sync {
            page_size,
            all_feeds,
        } => {
            let c = client(&cli)?;
            let mut store = Store::open(&db_path)?;
            if *all_feeds {
                engine::discover_shares(&c, &mut store)?;
            }
            let st = sync::pull(&c, &mut store, *page_size)?;
            let mut drives = Vec::new();
            if *all_feeds {
                let mut to_pull = sync::Drives::to_pull(&store)?;
                while let Some((_, pulled)) = to_pull.pull_next(&c, &mut store, *page_size) {
                    drives.push(pulled?);
                }
            }
            // Deletions reported by the drives' feeds, once every feed was read.
            store.apply_deferred_deletes(&Default::default())?;
            engine::refresh_links(&mut store)?;
            let tree = store.tree_stats()?;
            println!(
                "{}",
                serde_json::json!({ "pull": st, "drives": drives, "tree": tree })
            );
        }
        Cmd::Ls { path, recursive } => {
            let store = Store::open(&db_path)?;
            let node = store
                .resolve(path)?
                .with_context(|| format!("{path}: not found"))?;
            ls(&store, &node, *recursive, &mut String::new())?;
        }
        Cmd::Stats => {
            let store = Store::open(&db_path)?;
            let tree = store.tree_stats()?;
            let last_seq = store.last_seq(PERSONAL_FEED)?;
            println!(
                "{}",
                serde_json::json!({ "tree": tree, "last_seq": last_seq, "journal_mode": store.journal_mode()?,
                    "schema_version": store.schema_version()?, "cache": store.cache_usage()?,
                    "shares": store.shares()? })
            );
        }
        Cmd::ChangedSince { local_seq } => {
            let store = Store::open(&db_path)?;
            for n in store.changed_since(*local_seq)? {
                println!(
                    "{}",
                    serde_json::json!({"local_seq": n.local_seq, "id": n.id, "path": store.path_of(&n)?, "rev": n.rev})
                );
            }
        }
        Cmd::BenchIngest { count, page_size } => bench_ingest(&data_dir, *count, *page_size)?,
        Cmd::Mount {
            mountpoint,
            poll,
            threads,
            parallel,
            read_only,
            no_realtime,
            no_netwatch,
            wait_account,
            no_kernel_inval,
            ttl,
        } => mount(
            &cli,
            &data_dir,
            &cache_dir,
            mountpoint,
            MountOpts {
                poll: *poll,
                threads: *threads,
                parallel: *parallel,
                read_only: *read_only,
                realtime: !*no_realtime,
                netwatch: !*no_netwatch,
                wait_account: *wait_account,
                kernel_inval: !*no_kernel_inval,
                ttl: *ttl,
            },
        )
        .map(|()| {
            // Unmounted: exit now. Helper threads (network watcher blocked on a `gdbus monitor`
            // pipe, realtime socket) must not keep the process alive, or systemd waits for its
            // stop timeout before killing it.
            std::process::exit(0)
        })?,
        Cmd::Dump => {
            let store = Store::open(&db_path)?;
            let mut entries = serde_json::Map::new();
            let root = store.resolve("/")?.context("no root")?;
            dump(&store, &root, "", &mut entries)?;
            let files = entries.values().filter(|e| e["type"] == "file").count();
            let bytes: u64 = entries.values().filter_map(|e| e["size"].as_u64()).sum();
            println!(
                "{}",
                serde_json::json!({"dirs": entries.len() - files, "files": files, "bytes": bytes, "entries": entries})
            );
        }
        Cmd::Ops { all } => {
            let store = Store::open(&db_path)?;
            for op in store.ops(!*all)? {
                println!("{}", serde_json::to_string(&op)?);
            }
        }
        Cmd::Push => {
            let c = client(&cli)?;
            let mut store = Store::open(&db_path)?;
            let cache = ContentCache::new(&cache_dir)?;
            let ctx = twake_core::ops::Ctx {
                cache: Some(&cache),
                ..Default::default()
            };
            let st = twake_core::ops::run_pending(&c, &mut store, &ctx)?;
            println!("{}", serde_json::to_string(&st)?);
        }
        Cmd::Pin { path } | Cmd::Unpin { path } => {
            let pin = matches!(cli.cmd, Cmd::Pin { .. });
            let params = item_params(path);
            let sock = rpc::socket_path(&data_dir);
            let method = if pin { "pin" } else { "unpin" };
            if sock.exists() {
                let resp = rpc::call(&sock, method, params, false)?;
                println!("{resp}");
                if resp.get("error").is_some() {
                    std::process::exit(1);
                }
            } else {
                // Service not running: write the flag, the next start downloads.
                let store = Store::open(&db_path)?;
                let n = match params["id"].as_str() {
                    Some(id) => store.node_by_id(id)?,
                    None => store.resolve(params["path"].as_str().unwrap_or("/"))?,
                }
                .context("no such item")?;
                store.set_pinned(n.ino, pin)?;
                println!(
                    "{}",
                    serde_json::json!({"id": n.id, "path": store.path_of(&n)?, "pinned": pin})
                );
            }
        }
        Cmd::Conflicts { resolve } => {
            let sock = rpc::socket_path(&data_dir);
            match resolve {
                Some(v) => {
                    let id: i64 = v[0].parse().context("conflict id")?;
                    let resp = rpc::call(
                        &sock,
                        "conflicts.resolve",
                        serde_json::json!({"id": id, "choice": v[1]}),
                        false,
                    )?;
                    println!("{resp}");
                }
                None => {
                    let store = Store::open(&db_path)?;
                    for c in store.conflicts(true)? {
                        println!("{}", serde_json::to_string(&c)?);
                    }
                }
            }
        }
        Cmd::Account { cmd } => account_cmd(&cli, cmd)?,
        Cmd::Rpc {
            method,
            params,
            follow,
        } => {
            let params: serde_json::Value =
                serde_json::from_str(params).context("params must be JSON")?;
            let resp = rpc::call(&rpc::socket_path(&data_dir), method, params, *follow)?;
            if !*follow {
                println!("{resp}");
            }
            if resp.get("error").is_some() {
                std::process::exit(1);
            }
        }
    }
    Ok(())
}

/// `{"id": …}` from the `user.twake.id` xattr of a path in the mount, else `{"path": …}`.
fn item_params(path: &Path) -> serde_json::Value {
    if path.exists()
        && let Some(id) = getxattr(path, "user.twake.id")
    {
        return serde_json::json!({ "id": id });
    }
    serde_json::json!({ "path": path.to_string_lossy() })
}

fn getxattr(path: &Path, name: &str) -> Option<String> {
    use std::os::unix::ffi::OsStrExt;
    let p = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let n = std::ffi::CString::new(name).ok()?;
    let mut buf = vec![0u8; 512];
    // SAFETY: valid NUL-terminated strings and a writable buffer of buf.len() bytes.
    let len = unsafe { libc::getxattr(p.as_ptr(), n.as_ptr(), buf.as_mut_ptr().cast(), buf.len()) };
    if len <= 0 {
        return None;
    }
    buf.truncate(len as usize);
    String::from_utf8(buf).ok()
}

/// Synthetic tree: 1 directory per 50 files, nested 3 levels, JSON parsed like real pages.
fn bench_ingest(data_dir: &Path, count: u64, page_size: u64) -> Result<()> {
    let db = data_dir.join("bench.db");
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{ext}", db.display()));
    }
    let mut store = Store::open(&db)?;
    let t0 = std::time::Instant::now();
    let mut parse = Duration::ZERO;
    let mut seq = 0u64;
    while seq < count {
        let mut results = Vec::new();
        for _ in 0..page_size.min(count - seq) {
            seq += 1;
            let (id, doc) = if seq % 50 == 1 {
                let parent = if seq < 50 * 20 {
                    twake_core::ROOT_DIR_ID.to_string()
                } else {
                    format!("d{}", (seq / 50) / 20)
                };
                (
                    format!("d{}", seq / 50),
                    serde_json::json!({"_id": format!("d{}", seq / 50), "_rev": "1-abc",
                    "type": "directory", "name": format!("Dossier {}", seq / 50), "dir_id": parent,
                    "path": format!("/x/Dossier {}", seq / 50), "updated_at": "2026-12-13T21:59:29.470130977Z"}),
                )
            } else {
                (
                    format!("f{seq}"),
                    serde_json::json!({"_id": format!("f{seq}"), "_rev": "1-0d5d6765fee8d701213210d9a149c524",
                    "type": "file", "name": format!("Fichier {seq}.docx"), "dir_id": format!("d{}", seq / 50),
                    "size": "36657", "md5sum": "3juM8/t3AzeJ9aCAPw6Tgg==", "mime": "application/vnd.openxmlformats",
                    "trashed": false, "executable": false, "path": format!("/x/Dossier {}/Fichier {seq}.docx", seq / 50),
                    "updated_at": "2026-12-13T21:59:29.470130977Z", "class": "text",
                    "cozyMetadata": {"createdAt": "2026-12-13T21:59:29.470138607Z", "uploadedOn": "https://alice.example/"}}),
                )
            };
            results.push(serde_json::json!({"id": id, "seq": format!("{seq}-g1AAAACLeJzLYWBgYMpgTmHgzcvPy09JdcjLz8gv"),
                "doc": doc, "changes": [{"rev": "1-abc"}]}));
        }
        let body = serde_json::to_vec(
            &serde_json::json!({"last_seq": format!("{seq}-x"), "pending": count - seq, "results": results}),
        )?;
        let tp = std::time::Instant::now();
        let page: twake_core::model::ChangesPage = serde_json::from_slice(&body)?;
        parse += tp.elapsed();
        store.apply_page(PERSONAL_FEED, &page)?;
    }
    let total = t0.elapsed();
    let tree = store.tree_stats()?;
    let size = std::fs::metadata(&db)?.len()
        + std::fs::metadata(format!("{}-wal", db.display()))
            .map(|m| m.len())
            .unwrap_or(0);
    println!(
        "{}",
        serde_json::json!({"count": count, "page_size": page_size, "seconds_total_incl_generation": total.as_secs_f64(),
        "seconds_parse": parse.as_secs_f64(), "visible_files": tree.visible_files, "visible_dirs": tree.visible_dirs,
        "db_bytes": size})
    );
    let t = std::time::Instant::now();
    let _ = store.tree_stats()?;
    println!("{{\"tree_stats_seconds\": {}}}", t.elapsed().as_secs_f64());
    Ok(())
}

fn ls(
    store: &Store,
    dir: &twake_core::store::Node,
    recursive: bool,
    prefix: &mut String,
) -> Result<()> {
    if !dir.is_dir() {
        println!("{}\t{}", dir.size, store.path_of(dir)?);
        return Ok(());
    }
    for c in store.children(&dir.id)? {
        let state = if c.is_dir() {
            "dir"
        } else if c.local_content || c.is_tmp() {
            "pending"
        } else if store.cache_valid_for(&c)?.is_some() {
            "cached"
        } else {
            "online"
        };
        println!(
            "{state:7}{:>10}  {prefix}{}{}",
            c.size,
            c.name,
            if c.is_dir() { "/" } else { "" }
        );
        if recursive && c.is_dir() {
            let len = prefix.len();
            prefix.push_str(&c.name);
            prefix.push('/');
            ls(store, &c, true, prefix)?;
            prefix.truncate(len);
        }
    }
    Ok(())
}

fn dump(
    store: &Store,
    dir: &twake_core::store::Node,
    prefix: &str,
    out: &mut serde_json::Map<String, serde_json::Value>,
) -> Result<()> {
    for c in store.children(&dir.id)? {
        let p = format!("{prefix}/{}", c.name);
        out.insert(
            p.clone(),
            serde_json::json!({"type": if c.is_dir() {"directory"} else {"file"}, "id": c.id,
                "size": if c.is_dir() {0} else {c.size}, "md5": c.md5}),
        );
        if c.is_dir() {
            dump(store, &c, &p, out)?;
        }
    }
    Ok(())
}

struct MountOpts {
    poll: u64,
    threads: usize,
    parallel: usize,
    read_only: bool,
    realtime: bool,
    netwatch: bool,
    wait_account: u64,
    kernel_inval: bool,
    ttl: f64,
}

fn mount(
    cli: &Cli,
    data_dir: &Path,
    cache_dir: &Path,
    mountpoint: &Path,
    o: MountOpts,
) -> Result<()> {
    // Block SIGINT/SIGTERM before any thread is spawned (threads inherit the mask);
    // a dedicated thread waits for them and unmounts.
    // SAFETY: plain libc signal-set manipulation on a local sigset_t.
    let set = unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigaddset(&mut set, libc::SIGINT);
        libc::sigaddset(&mut set, libc::SIGTERM);
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        set
    };
    let started = std::time::Instant::now();
    let db_path = data_dir.join("twake.db");
    let creds = credentials_wait(cli, Duration::from_secs(o.wait_account))?;
    if creds.is_none() {
        bail!(
            "no account in the secret store: run the Twake Desktop NG wizard, or pass --token-file"
        );
    }
    let mut store = Store::open(&db_path)?;
    if let Some((acc, st)) = &creds {
        tracing::info!(instance = %acc.instance, store = %st.describe(), refresh = acc.can_refresh(), "account");
        // The database belongs to one Twake space: never mix two accounts.
        match store.meta_get("instance")? {
            Some(i) if i != acc.instance => bail!(
                "{} holds the data of {i}, not {}: move it away (sign-in with another account)",
                data_dir.display(),
                acc.instance
            ),
            Some(_) => {}
            None => store.meta_set("instance", &acc.instance)?,
        }
    }
    let client = creds
        .map(|(a, st)| client_of(a, st))
        .transpose()?
        .map(Arc::new);

    // First launch: the tree must be known before mounting.
    if store.last_seq(PERSONAL_FEED)?.is_none() {
        let c = client
            .as_ref()
            .context("empty database and no credentials: run `sync` first")?;
        let st = sync::pull(c, &mut store, sync::PAGE_SIZE).context("initial sync")?;
        tracing::info!(
            changes = st.changes,
            seconds = st.seconds,
            "initial sync done"
        );
    }

    let cache = Arc::new(ContentCache::new(cache_dir)?);
    let pending_dir = data_dir.join("pending");
    let kernel = Arc::new(kcache::KernelCache::default());
    let shared = Arc::new(engine::Shared::new(
        db_path.clone(),
        pending_dir.clone(),
        cache.clone(),
        client.clone(),
        kernel.clone(),
    ));
    let (tx, rx) = std::sync::mpsc::channel::<engine::Wake>();
    shared.set_sender(tx.clone());
    if o.netwatch {
        let s2 = shared.clone();
        twake_core::netwatch::spawn(shared.net.clone(), move |ev| s2.wake(engine::Wake::Net(ev)));
    }
    // Leftovers of a crash in the pending folder, ops without content (ADR 021).
    match twake_core::recovery::reconcile_pending(&mut store, &pending_dir) {
        Ok(r) if r.changed() => tracing::warn!(?r, "pending folder reconciled after a crash"),
        Ok(_) => {}
        Err(e) => tracing::error!("pending folder reconciliation failed: {e}"),
    }
    kernel.set_watermark(store.local_seq()?);
    kernel
        .disabled
        .store(!o.kernel_inval, std::sync::atomic::Ordering::Relaxed);
    let mut fs = fs::TwakeFs::new(
        store,
        client.clone(),
        cache,
        pending_dir,
        shared.clone(),
        kernel.clone(),
    );
    fs.ttl = Duration::from_secs_f64(o.ttl.max(0.0));
    // For `item.info {local_path}` (office editor): a plain directory until mounted.
    *shared.mountpoint.lock().unwrap() =
        Some(std::fs::canonicalize(mountpoint).unwrap_or_else(|_| mountpoint.to_owned()));
    // Local full-text index (ADR 028): background indexer of the contents on the device.
    match twake_index::sandbox::Sandbox::current_exe()
        .map_err(twake_index::Error::from)
        .and_then(|sandbox| {
            twake_index::indexer::spawn(twake_index::indexer::Config {
                db_path: db_path.clone(),
                paths: twake_index::Paths::of(data_dir),
                sandbox,
                contents: Arc::new(twake_index::indexer::CacheContents),
                round: Duration::from_secs(15),
                reindex_delay: twake_index::indexer::REINDEX_DELAY,
            })
        }) {
        Ok(h) => {
            let _ = shared.index.set(h);
        }
        Err(e) => tracing::error!("full-text index not available: {e}"),
    }
    rpc::serve(&rpc::socket_path(data_dir), shared.clone()).context("JSON-RPC socket")?;

    // Sync engine: its own SQLite connection (WAL: FUSE readers are not blocked).
    if let Some(c) = client.clone() {
        if o.realtime {
            let tx = tx.clone();
            let instance = c.base_url().to_owned();
            std::thread::spawn(move || {
                twake_core::realtime::run_with(
                    &instance,
                    &[twake_core::mirror::SHARINGS],
                    || c.access_token(),
                    |sig| tx.send(engine::Wake::Realtime(sig)).is_ok(),
                )
            });
        }
        let engine = engine::Engine {
            shared: shared.clone(),
            status_path: db_path.with_file_name("status.json"),
            poll: Duration::from_secs(o.poll),
            push: !o.read_only,
            parallel: o.parallel,
            drives_down: Default::default(),
        };
        std::thread::spawn(move || engine.run(rx));
    }

    let mp = mountpoint.to_owned();
    let sock = rpc::socket_path(data_dir);
    std::thread::spawn(move || {
        let mut sig = 0;
        // SAFETY: `set` is a valid, initialized sigset_t.
        unsafe { libc::sigwait(&set, &mut sig) };
        tracing::info!("signal {sig}: unmounting");
        let _ = std::fs::remove_file(&sock);
        let status = std::process::Command::new("fusermount3")
            .arg("-u")
            .arg("-z")
            .arg(&mp)
            .status();
        if !matches!(status, Ok(s) if s.success()) {
            tracing::error!("fusermount3 -u failed: {status:?}");
            std::process::exit(1);
        }
    });

    let mut cfg = fuser::Config::default();
    cfg.mount_options.extend([
        fuser::MountOption::FSName("twake".into()),
        fuser::MountOption::Subtype("twake".into()),
        fuser::MountOption::DefaultPermissions,
        fuser::MountOption::NoAtime,
    ]);
    if o.read_only {
        cfg.mount_options.push(fuser::MountOption::RO);
    }
    cfg.n_threads = Some(o.threads.max(1));
    if !mountpoint.is_dir() {
        bail!("{}: not a directory", mountpoint.display());
    }
    let session = fuser::spawn_mount(fs, mountpoint, &cfg).context("mount failed")?;
    kernel.set_notifier(session.notifier());
    tracing::info!(mountpoint = %mountpoint.display(), ms = started.elapsed().as_millis() as u64, "mounted");
    session.join()?;
    let _ = std::fs::remove_file(rpc::socket_path(data_dir));
    tracing::info!("unmounted");
    Ok(())
}
