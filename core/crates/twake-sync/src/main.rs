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
        /// Do not use the realtime WebSocket (polling only).
        #[arg(long)]
        no_realtime: bool,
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
            no_realtime,
        } => mount(
            &cli,
            &db_path,
            &cache_dir,
            mountpoint,
            *poll,
            *threads,
            *read_only,
            !*no_realtime,
        )?,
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

/// Why the engine thread wakes up.
enum Wake {
    /// A local change was queued (FUSE).
    Local,
    Realtime(twake_core::realtime::Signal),
}

struct Engine {
    client: Arc<Client>,
    db_path: PathBuf,
    status_path: PathBuf,
    net: fs::NetState,
    poll: Duration,
    push: bool,
}

impl Engine {
    /// Pull, push, pull again if something was pushed (our own echoes, server-side effects),
    /// until a cycle has nothing left: then the client is "up to date" in both directions.
    fn cycle(&self, store: &mut Store) -> twake_core::Result<(u64, u64, u64)> {
        let (mut pulled, mut pushed) = (0, 0);
        loop {
            let st = sync::pull(&self.client, store, 2000)?;
            pulled += st.changes;
            if !self.push {
                break;
            }
            let ops = twake_core::ops::run_pending(&self.client, store)?;
            pushed += ops.done;
            if ops.done == 0 {
                break;
            }
        }
        Ok((pulled, pushed, store.pending_ops()?))
    }

    fn write_status(&self, state: &str, pending: u64, extra: serde_json::Value) {
        let mut v = serde_json::json!({
            "state": state,
            "pending_ops": pending,
            "at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs_f64()).unwrap_or(0.0),
        });
        if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        let tmp = self.status_path.with_extension("json.tmp");
        if std::fs::write(&tmp, v.to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, &self.status_path);
        }
    }

    fn run(self, rx: std::sync::mpsc::Receiver<Wake>) {
        use std::sync::mpsc::RecvTimeoutError;
        let mut store = match Store::open(&self.db_path) {
            Ok(s) => s,
            Err(e) => return tracing::error!("engine: {e}"),
        };
        let t0 = std::time::Instant::now();
        let mut first = true;
        let mut offline = false;
        let mut realtime_up = false;
        loop {
            let t = std::time::Instant::now();
            self.write_status(
                if offline { "offline" } else { "syncing" },
                store.pending_ops().unwrap_or(0),
                serde_json::json!({}),
            );
            match self.cycle(&mut store) {
                Ok((pulled, pushed, pending)) => {
                    self.net.set_online();
                    if offline {
                        tracing::info!("back online");
                        offline = false;
                    }
                    if pulled + pushed > 0 || first {
                        tracing::info!(
                            pulled,
                            pushed,
                            pending,
                            ms = t.elapsed().as_millis() as u64,
                            since_start_ms = t0.elapsed().as_millis() as u64,
                            "up to date"
                        );
                    }
                    let state = if pending == 0 {
                        "up_to_date"
                    } else {
                        "pending_conflicts_or_deferred"
                    };
                    self.write_status(state, pending, serde_json::json!({
                        "since_start_s": t0.elapsed().as_secs_f64(), "last_cycle_s": t.elapsed().as_secs_f64(),
                        "pulled": pulled, "pushed": pushed, "realtime": realtime_up}));
                    first = false;
                }
                Err(e) if e.is_network() => {
                    self.net.set_offline();
                    if !offline {
                        tracing::warn!("offline, local changes stay queued: {e}");
                        offline = true;
                    }
                    self.write_status(
                        "offline",
                        store.pending_ops().unwrap_or(0),
                        serde_json::json!({}),
                    );
                }
                Err(e) => tracing::error!("sync cycle failed: {e}"),
            }
            // Next wake-up: polling timer (short while offline), any signal otherwise.
            let wait = if offline {
                Duration::from_secs(5).min(self.poll.max(Duration::from_secs(1)))
            } else if self.poll.is_zero() {
                Duration::from_secs(24 * 3600)
            } else {
                self.poll
            };
            let wake = match rx.recv_timeout(wait) {
                Ok(w) => Some(w),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            };
            // Debounce: merge a burst (successive saves of a file, a stream of server events).
            let delay = match wake {
                Some(Wake::Local) => Duration::from_millis(500),
                Some(Wake::Realtime(_)) => Duration::from_millis(100),
                None => Duration::ZERO,
            };
            let mut track = |w: &Wake| {
                if let Wake::Realtime(sig) = w {
                    realtime_up = *sig != twake_core::realtime::Signal::Disconnected;
                }
            };
            if let Some(w) = &wake {
                track(w);
            }
            std::thread::sleep(delay);
            while let Ok(w) = rx.try_recv() {
                track(&w);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn mount(
    cli: &Cli,
    db_path: &Path,
    cache_dir: &Path,
    mountpoint: &Path,
    poll: u64,
    threads: usize,
    read_only: bool,
    realtime: bool,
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

    let cache = ContentCache::new(cache_dir)?;
    let fs = fs::TwakeFs::new(store, client.clone(), cache, net.clone());

    // Sync engine: one thread pulls the changes feed and runs the offline queue, on its own
    // SQLite connection (WAL: FUSE readers are not blocked). Woken by FUSE (local change
    // queued), by the realtime WebSocket (server change), or by the polling timer.
    if let Some(c) = client.clone() {
        let (tx, rx) = std::sync::mpsc::channel::<Wake>();
        if !read_only {
            let (ftx, frx) = std::sync::mpsc::channel::<()>();
            fs.set_ops_signal(ftx);
            let tx = tx.clone();
            std::thread::spawn(move || {
                while frx.recv().is_ok() {
                    if tx.send(Wake::Local).is_err() {
                        break;
                    }
                }
            });
        }
        if realtime {
            let tx = tx.clone();
            let instance = c.base_url().to_owned();
            let token = c.access_token().to_owned();
            std::thread::spawn(move || {
                twake_core::realtime::run(&instance, &token, |sig| {
                    tx.send(Wake::Realtime(sig)).is_ok()
                })
            });
        }
        let engine = Engine {
            client: c,
            db_path: db_path.to_owned(),
            status_path: db_path.with_file_name("status.json"),
            net: net.clone(),
            poll: Duration::from_secs(poll),
            push: !read_only,
        };
        std::thread::spawn(move || engine.run(rx));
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
    tracing::info!(mountpoint = %mountpoint.display(), ms = started.elapsed().as_millis() as u64, "mounted");
    session.join()?;
    tracing::info!("unmounted");
    Ok(())
}
