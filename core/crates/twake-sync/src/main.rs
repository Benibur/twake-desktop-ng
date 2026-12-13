//! `twake-sync`: Twake Desktop NG sync service prototype (Linux).
//!
//! Commands: `sync` (pull the remote tree into SQLite), `ls` (browse the local tree, offline),
//! `stats`, `changed-since`, `mount` (FUSE 3 mount, with periodic pull).

mod fs;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use twake_core::api::{Client, Credentials};
use twake_core::cache::ContentCache;
use twake_core::store::Store;
use twake_core::{PERSONAL_FEED, sync};

#[derive(Parser)]
#[command(version, about = "Twake Desktop NG sync service (prototype)")]
struct Cli {
    /// Directory of the SQLite database (default: ~/.local/share/twake-desktop).
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,
    /// Content cache directory (default: ~/.cache/twake-desktop).
    #[arg(long, global = true)]
    cache_dir: Option<PathBuf>,
    /// JSON file with "instance" and "access_token" (output of `bin/stack token`).
    /// Defaults to $TWAKE_TOKEN_FILE.
    #[arg(long, global = true)]
    token_file: Option<PathBuf>,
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
        #[arg(long, default_value_t = 2000)]
        page_size: u32,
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
        /// Seconds between two pulls of the changes feed (0: never).
        #[arg(long, default_value_t = 30)]
        poll: u64,
        /// FUSE worker threads (a download does not block browsing).
        #[arg(long, default_value_t = 4)]
        threads: usize,
        /// Mount read-only (no local changes).
        #[arg(long)]
        read_only: bool,
    },
    /// Local operations queued for the server (offline queue), JSON lines.
    Ops {
        /// Also show parked ops (conflict, failed).
        #[arg(long)]
        all: bool,
    },
    /// Run the pending ops once (upload local changes); prints JSON stats.
    Push,
}

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn credentials(cli: &Cli) -> Result<Option<Credentials>> {
    let path = cli
        .token_file
        .clone()
        .or_else(|| std::env::var_os("TWAKE_TOKEN_FILE").map(PathBuf::from));
    let Some(path) = path else { return Ok(None) };
    let json =
        std::fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))?;
    Ok(Some(Credentials::from_json(&json)?))
}

fn client(cli: &Cli) -> Result<Client> {
    let creds = credentials(cli)?.context("--token-file (or TWAKE_TOKEN_FILE) is required")?;
    Ok(Client::new(&creds)?)
}

fn main() -> Result<()> {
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

    match &cli.cmd {
        Cmd::Sync { page_size } => {
            let c = client(&cli)?;
            let mut store = Store::open(&db_path)?;
            let st = sync::pull(&c, &mut store, *page_size)?;
            let tree = store.tree_stats()?;
            println!("{}", serde_json::json!({ "pull": st, "tree": tree }));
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
                serde_json::json!({ "tree": tree, "last_seq": last_seq, "journal_mode": store.journal_mode()? })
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
            read_only,
        } => mount(
            &cli, &db_path, &cache_dir, mountpoint, *poll, *threads, *read_only,
        )?,
        Cmd::Ops { all } => {
            let store = Store::open(&db_path)?;
            for op in store.ops(!*all)? {
                println!("{}", serde_json::to_string(&op)?);
            }
        }
        Cmd::Push => {
            let c = client(&cli)?;
            let mut store = Store::open(&db_path)?;
            let st = twake_core::ops::run_pending(&c, &mut store)?;
            println!("{}", serde_json::to_string(&st)?);
        }
    }
    Ok(())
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

fn mount(
    cli: &Cli,
    db_path: &Path,
    cache_dir: &Path,
    mountpoint: &Path,
    poll: u64,
    threads: usize,
    read_only: bool,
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
    let net = fs::NetState::default();
    let creds = credentials(cli)?;
    let client = creds.as_ref().map(Client::new).transpose()?.map(Arc::new);
    let mut store = Store::open(db_path)?;

    // First launch: the tree must be known before mounting.
    if store.last_seq(PERSONAL_FEED)?.is_none() {
        let c = client
            .as_ref()
            .context("empty database and no credentials: run `sync` first")?;
        let st = sync::pull(c, &mut store, 2000).context("initial sync")?;
        tracing::info!(
            changes = st.changes,
            seconds = st.seconds,
            "initial sync done"
        );
    }

    // Periodic pull on its own connection (WAL: readers are not blocked).
    if let (Some(c), true) = (client.clone(), poll > 0) {
        let db_path = db_path.to_owned();
        let net = net.clone();
        std::thread::spawn(move || {
            let mut store = match Store::open(&db_path) {
                Ok(s) => s,
                Err(e) => return tracing::error!("poll thread: {e}"),
            };
            let mut offline = false;
            loop {
                std::thread::sleep(Duration::from_secs(poll));
                match sync::pull(&c, &mut store, 2000) {
                    Ok(st) => {
                        net.set_online();
                        if offline {
                            tracing::info!("back online");
                            offline = false;
                        }
                        if st.changes > 0 {
                            tracing::info!(
                                changes = st.changes,
                                upserts = st.upserts,
                                deletes = st.deletes,
                                "pulled"
                            );
                        }
                    }
                    Err(e) if e.is_network() => {
                        net.set_offline();
                        if !offline {
                            tracing::warn!("offline, will retry: {e}");
                            offline = true;
                        }
                    }
                    Err(e) => tracing::error!("pull failed: {e}"),
                }
            }
        });
    }

    let cache = ContentCache::new(cache_dir)?;
    let fs = fs::TwakeFs::new(store, client.clone(), cache, net.clone());

    // Ops thread: replays the offline queue, woken on each queued change (and every 5 s).
    if let (Some(c), false) = (client.clone(), read_only) {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        fs.set_ops_signal(tx);
        let db_path = db_path.to_owned();
        let net = net.clone();
        std::thread::spawn(move || {
            let mut store = match Store::open(&db_path) {
                Ok(s) => s,
                Err(e) => return tracing::error!("ops thread: {e}"),
            };
            loop {
                let _ = rx.recv_timeout(Duration::from_secs(5));
                // Short delay to merge successive saves of the same file.
                std::thread::sleep(Duration::from_millis(500));
                while rx.try_recv().is_ok() {}
                if net.recently_offline() {
                    continue; // the poll thread clears the hint when the server is back
                }
                match twake_core::ops::run_pending(&c, &mut store) {
                    Ok(st) if st.done + st.conflicts + st.failed > 0 => {
                        tracing::info!(?st, "ops run")
                    }
                    Ok(_) => {}
                    Err(e) if e.is_network() => {
                        net.set_offline();
                        tracing::warn!("offline: uploads stay queued ({e})");
                    }
                    Err(e) => tracing::error!("ops run failed: {e}"),
                }
            }
        });
    }

    let mp = mountpoint.to_owned();
    std::thread::spawn(move || {
        let mut sig = 0;
        // SAFETY: `set` is a valid, initialized sigset_t.
        unsafe { libc::sigwait(&set, &mut sig) };
        tracing::info!("signal {sig}: unmounting");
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
    if read_only {
        cfg.mount_options.push(fuser::MountOption::RO);
    }
    cfg.n_threads = Some(threads.max(1));
    if !mountpoint.is_dir() {
        bail!("{}: not a directory", mountpoint.display());
    }
    let session = fuser::spawn_mount(fs, mountpoint, &cfg).context("mount failed")?;
    tracing::info!(mountpoint = %mountpoint.display(), "mounted");
    session.join()?;
    tracing::info!("unmounted");
    Ok(())
}
