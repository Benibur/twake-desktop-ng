//! Has macOS open an item for the application (`fp.show`).
//!
//! macOS lets a program into the folders of its own extension only. « Twake Desktop NG » is around « Twake Drive.app », which
//! has the extension: it would have to ask the user, and stops until the answer, even to have the Finder open them. This
//! service is one of « Twake Drive.app », which the supervisor has let in (`DriveFolder.enter`), and already runs: when macOS
//! starts another program of it, it registers its extension again, which cuts the downloads in progress.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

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
        let open = Command::new(&self.program)
            .args(reveal.then_some("-R"))
            .arg(path)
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
