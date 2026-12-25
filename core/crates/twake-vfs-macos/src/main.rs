//! `twake-vfs-macos serve`: the sync service of one account, started by the supervisor.

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use twake_core::api::Client;
use twake_core::cache::ContentCache;
use twake_core::secrets::{Account, FileStore, SecretStore};
use twake_core::store::Store;
use twake_core::{PERSONAL_FEED, sync};
use twake_service::{engine, rpc};
use twake_vfs_macos::fs::MacFs;

#[derive(Parser)]
#[command(version, about)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Runs the service of one account until its standard input closes.
    Serve(Serve),
}

#[derive(clap::Args)]
struct Serve {
    /// Folder of the account: database, sending queue, exchange folder.
    #[arg(long)]
    data_dir: PathBuf,
    /// Unix socket of the local API (104 bytes at most on macOS).
    #[arg(long)]
    socket: PathBuf,
    /// Account file (JSON of `twake_core::secrets::Account`, mode 600).
    #[arg(long)]
    token_file: PathBuf,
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
    let Cmd::Serve(o) = Cli::parse().cmd;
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
    serve(&o)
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

fn account(o: &Serve) -> Result<(Account, Arc<dyn SecretStore>)> {
    let store: Arc<dyn SecretStore> = Arc::new(FileStore::new(&o.token_file));
    let acc = store
        .load()
        .with_context(|| format!("reading {}", o.token_file.display()))?
        .with_context(|| format!("{}: no account", o.token_file.display()))?;
    Ok((acc, store))
}

fn serve(o: &Serve) -> Result<()> {
    let started = Instant::now();
    let pending = o.data_dir.join("pending");
    std::fs::create_dir_all(&pending)?;
    let _lock = lock(&o.data_dir)?;
    let (acc, secrets) = account(o)?;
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

    let vfs = Arc::new(MacFs::new(
        store,
        pending.clone(),
        o.data_dir.join("exchange"),
    )?);
    let shared = Arc::new(engine::Shared::new(
        db.clone(),
        pending,
        Arc::new(ContentCache::new(&o.data_dir.join("cache"))?),
        Some(client.clone()),
        vfs,
    ));
    let (tx, rx) = std::sync::mpsc::channel::<engine::Wake>();
    shared.set_sender(tx.clone());
    let s2 = shared.clone();
    twake_core::netwatch::spawn(shared.net.clone(), move |ev| s2.wake(engine::Wake::Net(ev)));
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
