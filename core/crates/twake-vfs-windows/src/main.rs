//! `twake-vfs`: Twake Desktop NG sync service for Windows (Cloud Files API prototype, lot 4).
//!
//! The whole implementation is Windows-only (`win` module); on other systems the binary
//! only says so, which keeps `cargo build` / `cargo test` / clippy of the workspace working
//! on Linux.

#[cfg(windows)]
mod win;

#[cfg(windows)]
fn main() -> anyhow::Result<()> {
    win::main()
}

#[cfg(not(windows))]
fn main() {
    eprintln!("twake-vfs: Windows only (Cloud Files API); on Linux use twake-sync mount");
    std::process::exit(2);
}
