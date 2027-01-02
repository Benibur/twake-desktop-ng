//! `twake-vfs-macos serve`: the sync service of one account, started by the supervisor. `twake-vfs-macos account`: its
//! tokens in the Keychain, for the application (ADR 015).

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use twake_core::api::Client;
use twake_core::cache::ContentCache;
use twake_core::secrets::{self, Account, AccountAction, FileStore, SecretStore};
use twake_core::store::Store;
use twake_core::{PERSONAL_FEED, sync};
use twake_index::indexer;
use twake_service::{engine, rpc};
use twake_vfs_macos::contents::FolderContents;
use twake_vfs_macos::fs::MacFs;
use twake_vfs_macos::open::Application;

#[derive(Parser)]
#[command(version, about)]
struct Cli {
    /// Address of the Twake space of the account, to find it in the Keychain.
    #[arg(long, global = true)]
    instance: Option<String>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Runs the service of one account until its standard input closes.
    Serve(Serve),
    /// The account in the Keychain: what the application writes, reads and removes.
    Account {
        #[command(subcommand)]
        cmd: AccountCmd,
    },
}

#[derive(Subcommand)]
enum AccountCmd {
    /// Stores the account given as JSON on the standard input (core/README.md, « Compte et jetons »).
    Save,
    /// Prints the account without its secrets, or all of it for the application.
    Show {
        #[arg(long)]
        secrets: bool,
    },
    Delete,
    /// Renews the access token now, and stores it.
    Refresh,
}

#[derive(clap::Args)]
struct Serve {
    /// Folder of the account: database, sending queue, exchange folder.
    #[arg(long)]
    data_dir: PathBuf,
    /// Unix socket of the local API (104 bytes at most on macOS).
    #[arg(long)]
    socket: PathBuf,
    /// Account file (JSON of `twake_core::secrets::Account`, mode 600) instead of the Keychain, for the development.
    #[arg(long)]
    token_file: Option<PathBuf>,
    /// Seconds between two readings of the changes feeds, realtime events aside.
    #[arg(long, default_value_t = 30)]
    poll: u64,
    /// Keeps running when the standard input closes (to start it by hand).
    #[arg(long)]
    detached: bool,
    #[arg(long, short)]
    verbose: bool,
}

fn main() -> Result<()> {
    // Hidden: the child that reads the text of one file for the index (`twake_index::sandbox`), before any setup.
    let argv: Vec<String> = std::env::args().collect();
    if argv.get(1).is_some_and(|a| a == "extract") {
        std::process::exit(twake_index::sandbox::child_main(&argv[2..]));
    }
    let cli = Cli::parse();
    let instance = cli.instance.as_deref();
    let o = match cli.cmd {
        Cmd::Serve(o) => o,
        Cmd::Account { cmd } => return account_command(instance, cmd),
    };
    let level = if o.verbose {
        tracing::Level::DEBUG
    } else {
        tracing::Level::INFO
    };
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .with_max_level(level)
        // A log that cannot be written (disk full, supervisor gone) must not stop a thread of the service.
        .log_internal_errors(false)
        .init();
    if !o.detached {
        // The supervisor holds the other end: the service does not outlive it.
        std::thread::spawn(|| {
            let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
            tracing::info!("supervisor gone: stopping");
            std::process::exit(0);
        });
    }
    serve(instance, &o)
}

fn account_command(instance: Option<&str>, cmd: AccountCmd) -> Result<()> {
    let action = match cmd {
        AccountCmd::Save => AccountAction::Save(std::io::read_to_string(std::io::stdin())?),
        AccountCmd::Show { secrets } => AccountAction::Show { secrets },
        AccountCmd::Delete => AccountAction::Delete,
        AccountCmd::Refresh => AccountAction::Refresh,
    };
    let store = secrets::os_store_for(instance)?;
    std::process::exit(secrets::account_command(store.into(), action)?)
}

/// One service per account folder. The lock goes with the process, however it ends.
fn lock(dir: &Path) -> Result<std::fs::File> {
    let f = std::fs::File::create(dir.join("lock"))?;
    let t0 = Instant::now();
    // SAFETY: plain flock on a descriptor we own.
    while unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        if t0.elapsed() > Duration::from_secs(10) {
            bail!("{}: another service uses this folder", dir.display());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(f)
}

fn account(instance: Option<&str>, o: &Serve) -> Result<(Account, Arc<dyn SecretStore>)> {
    let store: Arc<dyn SecretStore> = match &o.token_file {
        Some(p) => Arc::new(FileStore::new(p)),
        None => {
            secrets::no_dialog();
            secrets::os_store_for(instance)?.into()
        }
    };
    let acc = store
        .load()
        .with_context(|| format!("reading the account ({})", store.describe()))?
        .with_context(|| format!("no account ({})", store.describe()))?;
    Ok((acc, store))
}

/// The search in the contents (ADR 028). Without it, the rest of the service works.
fn start_index(db: &Path, o: &Serve, shared: &Arc<engine::Shared>) -> Result<()> {
    let contents = FolderContents::new(Store::open(db)?, shared.clone());
    let index = indexer::spawn(indexer::Config {
        db_path: db.to_owned(),
        paths: twake_index::Paths::of(&o.data_dir),
        sandbox: twake_index::sandbox::Sandbox::current_exe()?,
        contents: Arc::new(contents),
        round: Duration::from_secs(15),
        reindex_delay: indexer::REINDEX_DELAY,
    })?;
    let _ = shared.index.set(index);
    Ok(())
}

fn serve(instance: Option<&str>, o: &Serve) -> Result<()> {
    let started = Instant::now();
    let pending = o.data_dir.join("pending");
    std::fs::create_dir_all(&pending)?;
    let _lock = lock(&o.data_dir)?;
    let (acc, secrets) = account(instance, o)?;
    let db = o.data_dir.join("twake.db");
    let mut store = Store::open(&db)?;
    // The database belongs to one Twake space: never mix two accounts.
    match store.meta_get("instance")? {
        Some(i) if i != acc.instance => {
            bail!(
                "{} holds the data of {i}, not {}",
                o.data_dir.display(),
                acc.instance
            )
        }
        Some(_) => {}
        None => store.meta_set("instance", &acc.instance)?,
    }
    let client = Arc::new(Client::with_account(acc, secrets)?);

    // First launch: the tree must be known before macOS lists it.
    while store.last_seq(PERSONAL_FEED)?.is_none() {
        match sync::pull(&client, &mut store, sync::PAGE_SIZE) {
            Ok(st) => tracing::info!(
                changes = st.changes,
                seconds = st.seconds,
                "initial sync done"
            ),
            Err(e) if e.is_network() || e.is_unavailable() => {
                tracing::warn!("initial sync: {e}; trying again");
                std::thread::sleep(Duration::from_secs(5));
            }
            Err(e) => return Err(e).context("initial sync"),
        }
    }
    // Leftovers of a crash in the pending folder, ops without content (ADR 021).
    match twake_core::recovery::reconcile_pending(&mut store, &pending) {
        Ok(r) if r.changed() => tracing::warn!(?r, "pending folder reconciled after a crash"),
        Ok(_) => {}
        Err(e) => tracing::error!("pending folder reconciliation failed: {e}"),
    }

    let mut vfs = MacFs::new(store, pending.clone(), o.data_dir.join("exchange"))?;
    vfs.application = Application::around(&std::env::current_exe()?, &o.data_dir);
    let shared = Arc::new(engine::Shared::new(
        db.clone(),
        pending,
        Arc::new(ContentCache::new(&o.data_dir.join("cache"))?),
        Some(client.clone()),
        Arc::new(vfs),
    ));
    let (tx, rx) = std::sync::mpsc::channel::<engine::Wake>();
    shared.set_sender(tx.clone());
    let s2 = shared.clone();
    twake_core::netwatch::spawn(shared.net.clone(), move |ev| s2.wake(engine::Wake::Net(ev)));
    if let Err(e) = start_index(&db, o, &shared) {
        tracing::error!("no search in the contents: {e:#}");
    }
    if let Some(dir) = o.socket.parent() {
        std::fs::create_dir_all(dir)?;
    }
    rpc::serve(&o.socket, shared.clone()).context("local API")?;

    let instance = client.base_url().to_owned();
    let c = client.clone();
    std::thread::spawn(move || {
        twake_core::realtime::run_with(
            &instance,
            &[twake_core::mirror::SHARINGS],
            || c.access_token(),
            |sig| tx.send(engine::Wake::Realtime(sig)).is_ok(),
        )
    });
    tracing::info!(ms = started.elapsed().as_millis() as u64, "ready");
    engine::Engine {
        shared,
        status_path: db.with_file_name("status.json"),
        poll: Duration::from_secs(o.poll),
        push: true,
        parallel: 4,
        drives_down: Default::default(),
    }
    .run(rx);
    bail!("the engine stopped")
}
