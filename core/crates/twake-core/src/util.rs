//! Small helpers: md5 in the server format (base64), RFC 3339 timestamps.

use base64::Engine as _;
use md5::{Digest, Md5};
use std::io::{self, Write};

/// md5 of `data`, base64-encoded like the `md5sum` field of `io.cozy.files`.
/// Unix time in seconds (float).
pub fn now_s() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub fn md5_base64(data: &[u8]) -> String {
    let mut h = Md5::new();
    h.update(data);
    base64::engine::general_purpose::STANDARD.encode(h.finalize())
}

/// Sends one request per item, all at the same time; the answers in the order of the items.
pub fn in_parallel<T: Sync, R: Send>(
    items: &[T],
    send: impl Fn(&T) -> crate::Result<R> + Sync,
) -> Vec<crate::Result<R>> {
    if let [item] = items {
        return vec![send(item)];
    }
    let send = &send;
    std::thread::scope(|s| {
        let threads: Vec<_> = items
            .iter()
            .map(|item| s.spawn(move || send(item)))
            .collect();
        threads
            .into_iter()
            .map(|t| {
                t.join()
                    .unwrap_or_else(|_| Err(crate::Error::Other("request thread panicked".into())))
            })
            .collect()
    })
}

/// Writer adapter that computes the md5 of everything written through it.
pub struct Md5Writer<W: Write> {
    inner: W,
    hasher: Md5,
    pub written: u64,
}

impl<W: Write> Md5Writer<W> {
    pub fn new(inner: W) -> Self {
        Self {
            inner,
            hasher: Md5::new(),
            written: 0,
        }
    }
    /// Returns the inner writer and the base64 md5 of what was written.
    pub fn finish(self) -> (W, String) {
        let digest = self.hasher.finalize();
        (
            self.inner,
            base64::engine::general_purpose::STANDARD.encode(digest),
        )
    }
}

impl<W: Write> Write for Md5Writer<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.hasher.update(&buf[..n]);
        self.written += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// Parses an RFC 3339 timestamp ("2026-12-13T21:59:29.470130977Z", "...+01:00")
/// into Unix seconds. Returns None on malformed input (callers fall back to 0).
pub fn parse_rfc3339(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') {
        return None;
    }
    let num = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, mi, se) = (num(11..13)?, num(14..16)?, num(17..19)?);
    // Skip fractional seconds.
    let mut i = 19;
    if b.get(i) == Some(&b'.') {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    }
    let offset = match b.get(i) {
        Some(b'Z') | Some(b'z') | None => 0,
        Some(&c) if c == b'+' || c == b'-' => {
            let oh = num(i + 1..i + 3)?;
            let om = num(i + 4..i + 6)?;
            let o = oh * 3600 + om * 60;
            if c == b'+' { o } else { -o }
        }
        _ => return None,
    };
    Some(days_from_civil(y, mo, d) * 86400 + h * 3600 + mi * 60 + se - offset)
}

/// Today's date in the user's time zone as "YYYY-MM-DD" (conflict copies, recovered files, set-aside
/// folders): the calendar day the user sees, not UTC (Ben, 2026-12-15, 2.2). Same rule as the UI
/// (`conflictName` in app/src/office/platform.ts).
#[cfg(unix)]
pub fn today_local() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as libc::time_t)
        .unwrap_or(0);
    // SAFETY: localtime_r only writes into `tm`, which outlives the call.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    if unsafe { libc::localtime_r(&secs, &mut tm) }.is_null() {
        #[allow(clippy::unnecessary_cast)] // time_t is i32 on some targets
        let (y, m, d) = civil_from_days((secs as i64).div_euclid(86400));
        return format!("{y:04}-{m:02}-{d:02}");
    }
    format!(
        "{:04}-{:02}-{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday
    )
}

/// Today's date in the user's time zone as "YYYY-MM-DD" (see the Unix version).
#[cfg(windows)]
pub fn today_local() -> String {
    // SAFETY: GetLocalTime has no preconditions.
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!("{:04}-{:02}-{:02}", t.wYear, t.wMonth, t.wDay)
}

/// Inverse of [`days_from_civil`] (Howard Hinnant's algorithm).
#[cfg_attr(windows, allow(dead_code))]
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Days since 1970-01-01 (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn md5_matches_server_format() {
        // Empty file: the server reports "1B2M2Y8AsgTpgAmY7PhCfg==" (seen in the small dataset).
        assert_eq!(md5_base64(b""), "1B2M2Y8AsgTpgAmY7PhCfg==");
        let mut w = Md5Writer::new(Vec::new());
        w.write_all(b"hello ").unwrap();
        w.write_all(b"world").unwrap();
        let (buf, md5) = w.finish();
        assert_eq!(buf, b"hello world");
        assert_eq!(md5, md5_base64(b"hello world"));
    }

    #[test]
    fn rfc3339() {
        assert_eq!(parse_rfc3339("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339("2026-12-13T21:59:29.470130977Z"),
            Some(1797199169)
        );
        assert_eq!(parse_rfc3339("2026-12-13T22:59:29+01:00"), Some(1797199169));
        assert_eq!(parse_rfc3339("garbage"), None);
        assert_eq!(civil_from_days(1797199169 / 86400), (2026, 12, 13));
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(today_local().len(), 10);
    }

    /// Helper run in a child process with a given TZ (see `today_is_local_date`).
    #[test]
    #[ignore]
    fn print_today_local() {
        println!("TODAY={}", today_local());
    }

    /// Conflict copy dates follow the local time zone: UTC+14 and UTC-12 are always on different
    /// days, and each must match `date +%F` in that zone (POSIX TZ strings: no tzdata needed).
    #[cfg(unix)]
    #[test]
    fn today_is_local_date() {
        let ours = |tz: &str| {
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "util::tests::print_today_local",
                    "--ignored",
                    "--nocapture",
                ])
                .env("TZ", tz)
                .output()
                .unwrap();
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            text.lines()
                .find_map(|l| l.strip_prefix("TODAY="))
                .unwrap_or_else(|| panic!("no output for {tz}: {text}"))
                .to_string()
        };
        let date = |tz: &str| {
            let out = std::process::Command::new("date")
                .arg("+%F")
                .env("TZ", tz)
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        let mut seen = Vec::new();
        for tz in ["XST-14", "YST12"] {
            // (the two commands may straddle midnight in that zone: one retry)
            let (mut got, mut want) = (ours(tz), date(tz));
            if got != want {
                (got, want) = (ours(tz), date(tz));
            }
            assert_eq!(got, want, "TZ={tz}");
            seen.push(got);
        }
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert_ne!(
            seen[0], seen[1],
            "UTC+14 and UTC-12 give the same day: not local time"
        );
    }
}
