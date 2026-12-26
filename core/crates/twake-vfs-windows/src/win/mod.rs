//! Windows adapter: CLI, wiring of the provider (callbacks), engine, watcher and realtime.

mod cache;
mod cf;
mod drives;
mod engine;
mod index;
mod local;
mod pipe;
mod provider;
mod rpc;
mod watcher;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicI64;
use std::time::Duration;
use twake_core::api::{Client, Credentials};
use twake_core::secrets::{Account, FileStore, SecretStore};
use twake_core::store::Store;
use twake_core::{PERSONAL_FEED, sync};

#[derive(Parser)]
#[command(
    version,
    about = "Twake Desktop NG sync service for Windows (Cloud Files)"
)]
struct Cli {
    /// Sync root folder (default: %USERPROFILE%\Twake Drive).
    #[arg(long, global = true)]
    root: Option<PathBuf>,
    /// Data directory: twake.db, vfs.db, work files, status.json, token.json
    /// (default: %LOCALAPPDATA%\TwakeDesktop).
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,
    /// JSON file with the account ("instance", "access_token"…; default: <data-dir>\token.json).
    /// When it does not exist, the account is read from the Windows Credential Manager
    /// (generic credential `twake-desktop-ng/account`, written by the app's wizard).
    #[arg(long, global = true)]
    token_file: Option<PathBuf>,
    /// Also write logs to this file.
    #[arg(long, global = true)]
    log_file: Option<PathBuf>,
    /// Verbose logs (-v: debug, -vv: trace).
    #[arg(short, long, global = true, action = clap::ArgAction::Count)]
    verbose: u8,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Register (or update) the sync root with Windows, then exit.
    Register,
    /// Unregister the sync root (files stay on disk; placeholders become plain files).
    Unregister {
        /// Sync root id (default: the one of this account).
        #[arg(long)]
        id: Option<String>,
    },
    /// List the sync roots registered for this user.
    Roots,
    /// Run the provider: register, connect, sync until killed.
    Run {
        /// Seconds between two pulls of the changes feed (0: never).
        #[arg(long, default_value_t = 30)]
        poll: u64,
        /// Do not use the realtime WebSocket (polling only).
        #[arg(long)]
        no_realtime: bool,
        /// Do not set custom states (StorageProviderItemProperty).
        #[arg(long)]
        no_custom_states: bool,
        /// Seconds to wait for the account to appear in the Credential Manager (the app starts
        /// the service right after its wizard saved it).
        #[arg(long, default_value_t = 60)]
        wait_account: u64,
    },
    /// The OAuth account in the Windows Credential Manager (written by the app's wizard;
    /// schema: core/README.md « Compte et jetons »). Same commands as `twake-sync account`.
    Account {
        #[command(subcommand)]
        cmd: AccountCmd,
    },
    /// Call the running service's JSON-RPC API (named pipe): `rpc status`,
    /// `rpc item.info '{"path":"/Docs/a.docx"}'`, `rpc subscribe --follow`.
    Rpc {
        method: String,
        /// JSON parameters; `-` reads them from stdin.
        #[arg(default_value = "{}")]
        params: String,
        /// Keep printing notifications (for `subscribe`).
        #[arg(long)]
        follow: bool,
    },
    /// Pull the remote tree into the local database only (no placeholders).
    Sync,
    /// Visible tree of the local database as JSON (same shape as tests/core/walk_server.py).
    Dump,
    /// Local operations queued for the server, JSON lines.
    Ops {
        #[arg(long)]
        all: bool,
    },
    /// Placeholder states of a path (recursive for a directory), JSON lines.
    State { path: PathBuf },
    /// Print the engine status (status.json).
    Status,
    /// Set or clear the custom state of one item (identity / API test).
    SetCustomState {
        path: PathBuf,
        /// Text to show; omitted = clear.
        value: Option<String>,
    },
}

#[derive(Subcommand)]
enum AccountCmd {
    /// Store the account read as JSON on stdin.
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

fn env_dir(var: &str, fallback: &str) -> PathBuf {
    std::env::var_os(var)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(fallback))
}

pub fn main() -> Result<()> {
    // Text extraction child of the full-text indexer (`twake_index::sandbox`): hidden, before
    // any other work (no log, no database: it reads its standard input only).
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
    if let Some(f) = &cli.log_file {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(f)
            .with_context(|| format!("log file {}", f.display()))?;
        tracing_subscriber::fmt()
            .with_writer(std::sync::Mutex::new(file))
            .with_ansi(false)
            .with_max_level(level)
            .init();
    } else {
        tracing_subscriber::fmt()
            .with_writer(std::io::stderr)
            .with_ansi(false)
            .with_max_level(level)
            .init();
    }
    let root = cli
        .root
        .clone()
        .unwrap_or_else(|| env_dir("USERPROFILE", "C:\\Users\\Public").join("Twake Drive"));
    let data_dir = cli
        .data_dir
        .clone()
        .unwrap_or_else(|| env_dir("LOCALAPPDATA", "C:\\ProgramData").join("TwakeDesktop"));
    let token_file = cli
        .token_file
        .clone()
        .unwrap_or_else(|| data_dir.join("token.json"));
    let explicit = cli.token_file.is_some();
    let load = || -> Result<(Account, Arc<dyn SecretStore>)> {
        let store: Arc<dyn SecretStore> = if explicit || token_file.exists() {
            Arc::new(FileStore::new(&token_file))
        } else {
            Arc::from(twake_core::secrets::os_store()?)
        };
        let acc = store
            .load()?
            .with_context(|| format!("no account ({})", store.describe()))?;
        Ok((acc, store))
    };
    let creds = || -> Result<Credentials> {
        let (a, _) = load()?;
        Ok(Credentials {
            instance: a.instance,
            access_token: a.access_token,
        })
    };
    let db_path = data_dir.join("twake.db");
    let account = |c: &Credentials| -> String {
        c.instance
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_end_matches('/')
            .to_owned()
    };

    match cli.cmd {
        Cmd::Register => {
            let c = creds()?;
            let id = cf::sync_root_id(&account(&c))?;
            cf::ensure_dir(&root)?;
            cf::register(&root, &id, "Twake Drive", &icon(), trash_url(&c).as_deref())?;
            println!("{}", serde_json::json!({"registered": id, "root": root}));
        }
        Cmd::Unregister { id } => {
            let id = match id {
                Some(i) => i,
                None => cf::sync_root_id(&account(&creds()?))?,
            };
            cf::unregister(&id)?;
            println!("{}", serde_json::json!({"unregistered": id}));
        }
        Cmd::Roots => {
            for (id, path) in cf::list_sync_roots()? {
                println!("{}", serde_json::json!({"id": id, "path": path}));
            }
        }
        Cmd::Run {
            poll,
            no_realtime,
            no_custom_states,
            wait_account,
        } => {
            // One service per session and data folder: the product's (default folder), and a
            // test service with its own --data-dir next to it (tests/windows/drives.sh).
            let scope = cli
                .data_dir
                .as_ref()
                .map(|d| d.to_string_lossy().to_lowercase());
            if !pipe::single_instance(scope.as_deref())? {
                tracing::warn!("already running in this session: exiting");
                bail!("twake-vfs run is already running in this session");
            }
            // The Credential Manager may not hold the account yet (wizard still running).
            let t0 = std::time::Instant::now();
            let account = loop {
                match load() {
                    Ok(a) => break Some(a),
                    Err(e) if t0.elapsed() < Duration::from_secs(wait_account) => {
                        tracing::warn!("no account yet, retrying: {e:#}");
                        std::thread::sleep(Duration::from_secs(2));
                    }
                    Err(e) => {
                        tracing::error!("{e:#}");
                        break None;
                    }
                }
            };
            // A fatal error goes to the log file too (stderr is not kept when the app starts
            // the service): the app's supervision starts it again.
            if let Err(e) = run(
                &root,
                &data_dir,
                account,
                poll,
                !no_realtime,
                !no_custom_states,
            ) {
                tracing::error!("service stopped: {e:#}");
                return Err(e);
            }
        }
        Cmd::Account { cmd } => {
            use twake_core::secrets::AccountAction;
            let store: Arc<dyn SecretStore> = if explicit || token_file.exists() {
                Arc::new(FileStore::new(&token_file))
            } else {
                Arc::from(twake_core::secrets::os_store()?)
            };
            let action = match cmd {
                AccountCmd::Save => {
                    let mut json = String::new();
                    std::io::Read::read_to_string(&mut std::io::stdin(), &mut json)?;
                    AccountAction::Save(json)
                }
                AccountCmd::Show { secrets } => AccountAction::Show { secrets },
                AccountCmd::Delete => AccountAction::Delete,
                AccountCmd::Refresh => AccountAction::Refresh,
            };
            let code = twake_core::secrets::account_command(store, action)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Cmd::Rpc {
            method,
            params,
            follow,
        } => {
            // "-": JSON read from stdin (PowerShell 5.1 mangles quotes in native arguments).
            let params = if params == "-" {
                let mut s = String::new();
                std::io::Read::read_to_string(&mut std::io::stdin(), &mut s)?;
                // PowerShell 5.1 pipes UTF-8 with a byte order mark.
                s.trim_start_matches('\u{feff}').to_owned()
            } else {
                params
            };
            let params: serde_json::Value =
                serde_json::from_str(&params).context("params: JSON expected")?;
            let resp = rpc::call(&data_dir, &method, params, follow)?;
            if !follow {
                println!("{resp}");
            }
            if resp.get("error").is_some() {
                std::process::exit(1);
            }
        }
        Cmd::Sync => {
            let (a, st) = load()?;
            let c = Client::with_account(a, st)?;
            let mut store = Store::open(&db_path)?;
            let st = sync::pull(&c, &mut store, 2000)?;
            println!(
                "{}",
                serde_json::json!({"pull": st, "tree": store.tree_stats()?})
            );
        }
        Cmd::Dump => {
            let store = Store::open(&db_path)?;
            let mut entries = serde_json::Map::new();
            let root_node = store.resolve("/")?.context("no root")?;
            dump(&store, &root_node, "", &mut entries)?;
            let files = entries.values().filter(|e| e["type"] == "file").count();
            let bytes: u64 = entries.values().filter_map(|e| e["size"].as_u64()).sum();
            println!(
                "{}",
                serde_json::json!({"dirs": entries.len() - files, "files": files, "bytes": bytes, "entries": entries})
            );
        }
        Cmd::Ops { all } => {
            let store = Store::open(&db_path)?;
            for op in store.ops(!all)? {
                println!("{}", serde_json::to_string(&op)?);
            }
        }
        Cmd::State { path } => state(&root, &path)?,
        Cmd::Status => {
            let s = std::fs::read_to_string(data_dir.join("status.json"))
                .context("no status.json (provider not started?)")?;
            println!("{s}");
        }
        Cmd::SetCustomState { path, value } => {
            let v = value
                .as_deref()
                .map(|v| (v, "%SystemRoot%\\System32\\imageres.dll,-1401"));
            cf::set_custom_state(&path, v)?;
            cf::shell_refresh(&path);
            println!("{}", serde_json::json!({"ok": true}));
        }
    }
    Ok(())
}

/// Twake trash of the account, in the Drive web app (flat subdomains: `<user>-drive.<domain>`).
fn trash_url(c: &Credentials) -> Option<String> {
    let host = c.instance.strip_prefix("https://")?.trim_end_matches('/');
    let (user, domain) = host.split_once('.')?;
    Some(format!("https://{user}-drive.{domain}/#/trash"))
}

/// Icon of the navigation pane entry: the app's icon when twake-vfs.exe runs from the installed app
/// (`<install>\resources\bin\twake-vfs.exe`, next to `<install>\twake-desktop-ng.exe`), else a cloud icon of
/// Windows (development, tests).
fn icon() -> String {
    std::env::current_exe()
        .ok()
        .and_then(|p| Some(p.parent()?.parent()?.parent()?.join("twake-desktop-ng.exe")))
        .filter(|p| p.is_file())
        .map(|p| format!("{},0", p.display()))
        .unwrap_or_else(|| "%SystemRoot%\\System32\\imageres.dll,-1043".into())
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

fn state(root: &Path, path: &Path) -> Result<()> {
    let mut stack = vec![path.to_owned()];
    while let Some(p) = stack.pop() {
        let md = std::fs::symlink_metadata(&p).with_context(|| format!("{}", p.display()))?;
        let a = md.file_attributes();
        let ph = cf::placeholder_info(&p).ok().flatten();
        let rel = p
            .strip_prefix(root)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| p.to_string_lossy().into_owned());
        println!(
            "{}",
            serde_json::json!({
                "path": rel, "dir": a & cf::ATTR_DIRECTORY != 0, "size": md.file_size(),
                "placeholder": ph.is_some(), "ino": ph.as_ref().and_then(|p| p.ino),
                "in_sync": ph.as_ref().map(|p| p.in_sync), "pin": ph.as_ref().map(|p| p.pin),
                "on_disk": ph.as_ref().map(|p| p.on_disk),
                "hydrated": a & (cf::ATTR_RECALL_ON_DATA_ACCESS | cf::ATTR_OFFLINE | cf::ATTR_RECALL_ON_OPEN) == 0,
                "pinned": a & cf::ATTR_PINNED != 0, "unpinned": a & cf::ATTR_UNPINNED != 0,
                "attributes": format!("0x{a:08x}"),
            })
        );
        if a & cf::ATTR_DIRECTORY != 0 {
            let mut children: Vec<PathBuf> =
                std::fs::read_dir(&p)?.flatten().map(|e| e.path()).collect();
            children.sort();
            children.reverse();
            stack.extend(children);
        }
    }
    Ok(())
}

/// First start with this data dir (empty local base) on a folder that already has content:
/// files of another sign-in, of an uninstalled version, or the user's own. The scan would take
/// them all for new local files and upload them (as conflict copies next to the server's).
/// The folder is renamed `<root> (ancien <date>)` instead: nothing is sent, nothing is lost.
fn set_aside_foreign_root(root: &Path, local_db: &Path) -> Result<()> {
    let fresh = !local_db.exists() || local::LocalDb::open(local_db)?.all()?.is_empty();
    let has_content = std::fs::read_dir(root)
        .map(|mut rd| {
            rd.any(|e| e.is_ok_and(|e| !engine::ignored(&e.file_name().to_string_lossy())))
        })
        .unwrap_or(false);
    if !fresh || !has_content {
        return Ok(());
    }
    let stamp = format!(
        "{} {}",
        twake_core::util::today_local(),
        engine::now() % 86400
    );
    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Twake Drive".into());
    let aside = root.with_file_name(format!("{name} (ancien {stamp})"));
    std::fs::rename(root, &aside).with_context(|| {
        format!(
            "{} is not empty and is not known to this service: move its content away first",
            root.display()
        )
    })?;
    tracing::warn!(
        from = %root.display(),
        to = %aside.display(),
        "folder not empty at first start: set aside (nothing uploaded)"
    );
    Ok(())
}

fn run(
    root: &Path,
    data_dir: &Path,
    account: Option<(Account, Arc<dyn SecretStore>)>,
    poll: u64,
    realtime: bool,
    custom_states: bool,
) -> Result<()> {
    let started = std::time::Instant::now();
    cf::ensure_dir(data_dir)?;
    let work_dir = cf::ensure_dir(&data_dir.join("work"))?;
    set_aside_foreign_root(root, &data_dir.join("vfs.db"))?;
    cf::ensure_dir(root)?;
    let db_path = data_dir.join("twake.db");
    let creds = account.as_ref().map(|(a, _)| Credentials {
        instance: a.instance.clone(),
        access_token: a.access_token.clone(),
    });
    let client = account
        .map(|(a, st)| Client::with_account(a, st))
        .transpose()?
        .map(Arc::new);
    let Some(c) = &creds else {
        bail!("no credentials (token file or Credential Manager)");
    };
    let id = cf::sync_root_id(
        c.instance
            .trim_start_matches("https://")
            .trim_end_matches('/'),
    )?;
    cf::register(root, &id, "Twake Drive", &icon(), trash_url(c).as_deref())?;
    tracing::info!(id, root = %root.display(), "sync root registered");

    let mut store = Store::open(&db_path)?;
    // Never mix two Twake spaces in one database (like `twake-sync mount`).
    match store.meta_get("instance")? {
        Some(i) if i != c.instance => bail!(
            "{} holds the data of {i}, not {}: move it away to sign in to another space",
            data_dir.display(),
            c.instance
        ),
        Some(_) => {}
        None => store.meta_set("instance", &c.instance)?,
    }
    if store.last_seq(PERSONAL_FEED)?.is_none()
        && let Some(cl) = &client
    {
        let st = sync::pull(cl, &mut store, 2000).context("initial sync")?;
        tracing::info!(
            changes = st.changes,
            seconds = st.seconds,
            "initial sync done"
        );
    }
    let offline_since = Arc::new(AtomicI64::new(0));
    let hydrated = Arc::new(cache::Hydrated::default());
    provider::Provider::install(
        root.to_owned(),
        client.clone(),
        Store::open(&db_path)?,
        offline_since.clone(),
        hydrated.clone(),
    );
    let key = provider::connect(root).context("CfConnectSyncRoot")?;
    tracing::info!(
        ms = started.elapsed().as_millis() as u64,
        "sync root connected"
    );

    let (tx, rx) = std::sync::mpsc::channel::<engine::Wake>();
    let shared = Arc::new(engine::Shared::new(
        root.to_owned(),
        db_path.clone(),
        data_dir.join("vfs.db"),
        offline_since.clone(),
        hydrated,
    ));
    shared.set_sender(tx.clone());
    let pipe_name = {
        let s = shared.clone();
        let next_conn = std::sync::atomic::AtomicU64::new(1);
        pipe::serve(data_dir, move |conn| {
            let id = next_conn.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            rpc::handle(conn, &s, id)
        })?
    };
    {
        let tx = tx.clone();
        let r = root.to_owned();
        let s = shared.clone();
        std::thread::spawn(move || {
            // The notified paths are what the engine's next scan looks at.
            watcher::watch(&r, |changes| {
                !s.note_changes(&changes) || tx.send(engine::Wake::Local).is_ok()
            })
        });
    }
    if realtime && let Some(cl) = client.clone() {
        let tx = tx.clone();
        let instance = cl.base_url().to_owned();
        std::thread::spawn(move || {
            // Also the sharings: a drive added, removed or whose rights changed is seen at once.
            twake_core::realtime::run_with(
                &instance,
                &[twake_core::mirror::SHARINGS],
                || cl.access_token(),
                |sig| tx.send(engine::Wake::Realtime(sig)).is_ok(),
            )
        });
    }
    let eng = engine::Engine::new(
        root.to_owned(),
        client,
        store,
        local::LocalDb::open(&data_dir.join("vfs.db"))?,
        work_dir,
        data_dir.join("status.json"),
        offline_since,
        Duration::from_secs(poll),
        custom_states,
        shared.clone(),
    );
    start_index(root, data_dir, &db_path, &shared);
    // The engine runs on this thread until the process is killed.
    tracing::debug!(pipe = pipe_name, "engine starting");
    eng.run(rx);
    provider::disconnect(key);
    Ok(())
}

/// Local full-text index (ADR 028): background indexer of the downloaded files of the sync
/// root (`index.rs`), extraction in the confined child (`twake-vfs extract`). Not available: the
/// rest of the service runs (search by name only).
fn start_index(root: &Path, data_dir: &Path, db_path: &Path, shared: &Arc<engine::Shared>) {
    let contents = match index::SyncRootContents::open(root, &data_dir.join("vfs.db"), db_path) {
        Ok(c) => Arc::new(c),
        Err(e) => {
            tracing::error!("full-text index not available: {e}");
            return;
        }
    };
    let h = twake_index::sandbox::Sandbox::current_exe()
        .map_err(twake_index::Error::from)
        .and_then(|sandbox| {
            twake_index::indexer::spawn(twake_index::indexer::Config {
                db_path: db_path.to_owned(),
                paths: twake_index::Paths::of(data_dir),
                sandbox,
                contents,
                round: Duration::from_secs(15),
                reindex_delay: twake_index::indexer::REINDEX_DELAY,
            })
        });
    match h {
        Ok(h) => {
            // A placeholder downloaded (opened, pinned): its content can be indexed now.
            let h2 = h.clone();
            provider::on_hydrated(move || h2.recheck_absent());
            let _ = shared.index.set(h);
        }
        Err(e) => tracing::error!("full-text index not available: {e}"),
    }
}
