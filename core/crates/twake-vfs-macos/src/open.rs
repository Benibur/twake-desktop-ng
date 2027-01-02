//! Has macOS open an item for the application (`fp.show`), and the application show one for the Finder (`fp.act`).
//!
//! macOS lets a program into the folders of its own extension only. « Twake Desktop NG » is around « Twake Drive.app », which
//! has the extension: it would have to ask the user, and stops until the answer, even to have the Finder open them. This
//! service is one of « Twake Drive.app », which the supervisor has let in (`DriveFolder.enter`), and already runs: when macOS
//! starts another program of it, it registers its extension again, which cuts the downloads in progress.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

/// The application of the user, for what needs a window.
pub struct Application {
    pub path: PathBuf,
    /// The account of this service, as the application calls it.
    pub account: String,
}

impl Application {
    /// `program`: `<application>/Contents/Helpers/Twake Drive.app/Contents/MacOS/twake-vfs-macos`; `data_dir`:
    /// `accounts/<account>/data`.
    pub fn around(program: &Path, data_dir: &Path) -> Option<Self> {
        let path = program.ancestors().nth(6)?;
        Some(Self {
            path: path
                .extension()
                .is_some_and(|e| e == "app")
                .then(|| path.to_owned())?,
            account: data_dir.parent()?.file_name()?.to_str()?.to_owned(),
        })
    }
}

pub struct Opener {
    pub program: PathBuf,
    /// Time before the caller is answered all the same: a big application starts, or macOS asks the user something.
    pub patience: Duration,
}

impl Default for Opener {
    fn default() -> Self {
        Self {
            program: "/usr/bin/open".into(),
            patience: Duration::from_secs(5), // the application waits 10 s for an answer
        }
    }
}

impl Opener {
    /// As a double click does, or in its folder (`reveal`).
    pub fn open(&self, path: &Path, reveal: bool) -> Result<(), String> {
        let reveal = reveal.then_some(OsStr::new("-R"));
        self.run(reveal.into_iter().chain([path.as_os_str()]))
    }

    /// Gives `application` an address to read. It does not declare the scheme to macOS, so that only a program of this Mac can
    /// do so: a web page cannot.
    pub fn tell(&self, application: &Path, address: &str) -> Result<(), String> {
        self.run([OsStr::new("-a"), application.as_os_str(), address.as_ref()])
    }

    fn run<'a>(&self, args: impl IntoIterator<Item = &'a OsStr>) -> Result<(), String> {
        let open = Command::new(&self.program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("{}: {e}", self.program.display()))?;
        let (tell, told) = mpsc::channel();
        std::thread::spawn(move || tell.send(open.wait_with_output()));
        match told.recv_timeout(self.patience) {
            Ok(Ok(o)) if !o.status.success() => {
                Err(String::from_utf8_lossy(&o.stderr).trim().to_owned())
            }
            Ok(Err(e)) => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}
